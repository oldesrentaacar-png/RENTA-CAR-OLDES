"use server";

import { revalidatePath } from "next/cache";

import { actionError, actionSuccess, type ActionResult } from "@/lib/actions/types";
import { writeAuditLog } from "@/lib/audit";
import { assertAnyPermission, assertPermission } from "@/lib/auth/guards";
import {
  balanceAfterPayment,
  displayBalanceDue,
  owedAfterCourtesy,
  unappliedCourtesyAmount,
} from "@/lib/contracts/amount-owed";
import { applyContractIvaToAmount } from "@/lib/pdf/contract-billing";
import {
  dailyRateAfterCommercialDiscount,
  recoverCommercialDiscountPercent,
} from "@/lib/calculations/quote";
import { calculateReturnSettlement } from "@/lib/calculations/rental-close";
import { appTodayDateString, formatAppDate, rentalDaysBetween } from "@/lib/dates";
import { isSupabaseAdminConfigured, isSupabaseConfigured } from "@/lib/env";
import { mapPostgresError, toUserMessage } from "@/lib/errors";
import { requireSaved } from "@/lib/db/staff-write";
import { PAYMENT_METHOD_LABELS } from "@/lib/labels";
import { formatMoney, settleCents, toCents, toNumber } from "@/lib/money";
import { formatZodIssues, firstRelation } from "@/lib/validation/form-helpers";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import {
  paymentReceiptSchema,
  paymentRefundSchema,
  paymentReceiptSearchSchema,
} from "@/lib/validation/payment-receipt";
import {
  buildPaymentReceiptWhatsAppMessage,
  buildWaMeLink,
} from "@/lib/whatsapp";
import { buildReceiptPdfShareUrl } from "@/lib/receipts/share-token";
import type { PaymentMethod, PaymentReceipt } from "@/types/database";
import type { PaginatedResult } from "@/types/api";
import type { PaymentReceiptPdfProps } from "@/lib/pdf/payment-receipt-pdf";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getCustomerDisplayName } from "@/lib/customers";

function parseReceiptForm(formData: FormData) {
  return {
    customerId: formData.get("customerId"),
    contractId: formData.get("contractId"),
    reservationId: formData.get("reservationId"),
    amount: formData.get("amount"),
    paymentMethod: formData.get("paymentMethod") || "CASH",
    concept: formData.get("concept") || "Abono",
    notes: formData.get("notes"),
    createIncome: formData.get("createIncome") ?? "true",
    incomeType: formData.get("incomeType") || "RENTAL",
  };
}

function isMissingColumnError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const message = String(
    (error as { message?: string }).message ??
      (error as { details?: string }).details ??
      "",
  ).toLowerCase();
  return (
    message.includes("column") &&
    (message.includes("does not exist") || message.includes("schema cache"))
  );
}

type ContractBillingSnapshot = {
  owed: number;
  previousPaid: number;
  newPaid: number;
  balanceDue: number;
  paymentStatus: "PENDING" | "PARTIAL" | "PAID";
};

const CONTRACT_BILLING_COLUMNS =
  "status, closed_at, total, subtotal, tax_amount, apply_iva, tax_rate, agreed_rate, discount_percent, discount_amount, insurance, start_at, end_at, actual_return_at, courtesy_amount, courtesy_hours, courtesy_days, grace_extra_days_waived, extra_line_items, amount_paid, balance_due, extra_charges, damage_charges, fuel_charges, complementary_amount";

type ContractBillingRow = {
  status?: string | null;
  closed_at?: string | null;
  total: number;
  subtotal?: number | null;
  tax_amount?: number | null;
  apply_iva?: boolean | null;
  tax_rate?: number | null;
  agreed_rate?: number | null;
  discount_percent?: number | null;
  discount_amount?: number | null;
  insurance?: number | null;
  start_at?: string | null;
  end_at?: string | null;
  actual_return_at?: string | null;
  courtesy_amount?: number | null;
  courtesy_hours?: number | null;
  courtesy_days?: number | null;
  grace_extra_days_waived?: number | null;
  extra_line_items?: Array<{ label?: string | null; amount?: number | null }> | null;
  amount_paid?: number | null;
  balance_due?: number | null;
  extra_charges?: number | null;
  damage_charges?: number | null;
  fuel_charges?: number | null;
  complementary_amount?: number | null;
};

function snapshotFromBillingRow(
  row: ContractBillingRow,
  paid: number,
): ContractBillingSnapshot {
  const previousPaid = Number(row.amount_paid ?? 0);
  const status = String(row.status ?? "").toUpperCase();
  const alreadyClosed =
    Boolean(row.closed_at) || status === "COMPLETED" || status === "CANCELLED";

  // Closed contracts: never re-derive days from agreed_rate. That was CTR-052
  // ($4 = 2 × $2 list vs commercial). Advance the stored saldo by the abono.
  if (alreadyClosed && row.balance_due != null) {
    const storedBalance = Number(row.balance_due);
    const owed = Math.max(0, previousPaid + Math.max(0, storedBalance));
    const balanceDue = balanceAfterPayment(owed, paid);
    const paymentStatus =
      balanceDue <= 0 ? "PAID" : paid > 0 ? "PARTIAL" : "PENDING";
    return {
      owed,
      previousPaid,
      newPaid: paid,
      balanceDue,
      paymentStatus,
    };
  }

  const charges =
    Number(row.extra_charges ?? 0) +
    Number(row.damage_charges ?? 0) +
    Number(row.fuel_charges ?? 0) +
    Number(row.complementary_amount ?? 0);
  const extraLines = (row.extra_line_items ?? []).reduce((sum, item) => {
    const amount = Number(item?.amount ?? 0);
    return sum + (amount > 0 ? amount : 0);
  }, 0);
  const rentalDays =
    row.start_at && row.end_at ? rentalDaysBetween(row.start_at, row.end_at) : 1;
  const discountPercent = recoverCommercialDiscountPercent({
    agreedRate: Number(row.agreed_rate ?? 0),
    rentalDays,
    discountPercent: row.discount_percent,
    discountAmount: row.discount_amount,
  });
  const billedDailyRate = dailyRateAfterCommercialDiscount(
    Number(row.agreed_rate ?? 0),
    discountPercent,
  );
  const settlement =
    row.actual_return_at && row.start_at && row.end_at
      ? calculateReturnSettlement({
          startAt: row.start_at,
          scheduledEndAt: row.end_at,
          actualReturnAt: row.actual_return_at,
          dailyRate: billedDailyRate,
          courtesyHours: Number(row.courtesy_hours ?? 0),
          courtesyDays: Number(row.courtesy_days ?? 0),
          manualExtraDaysWaived: Number(row.grace_extra_days_waived ?? 0),
        })
      : null;
  const dayAdjustment = applyContractIvaToAmount(
    settlement?.dayAdjustment ?? 0,
    Boolean(row.apply_iva),
    row.tax_rate,
  );
  const unappliedCourtesy = unappliedCourtesyAmount({
    agreedRate: Number(row.agreed_rate ?? 0),
    rentalDays,
    insurance: Number(row.insurance ?? 0),
    extraLinesTotal: extraLines,
    subtotal: row.subtotal,
    total: Number(row.total ?? 0),
    taxAmount: Number(row.tax_amount ?? 0),
    applyIva: Boolean(row.apply_iva),
    courtesyAmount: Number(row.courtesy_amount ?? 0),
  });
  const owed = owedAfterCourtesy({
    total: Number(row.total ?? 0),
    charges,
    dayAdjustment,
    unappliedCourtesy,
  });
  const balanceDue = balanceAfterPayment(owed, paid);
  const paymentStatus =
    balanceDue <= 0 ? "PAID" : paid > 0 ? "PARTIAL" : "PENDING";
  return {
    owed,
    previousPaid,
    newPaid: paid,
    balanceDue,
    paymentStatus,
  };
}

async function readContractBilling(
  supabase: Awaited<ReturnType<typeof createClient>>,
  contractId: string,
  abonoAmount: number,
): Promise<ContractBillingSnapshot | null> {
  try {
    const { data, error } = await supabase
      .from("contracts")
      .select(CONTRACT_BILLING_COLUMNS)
      .eq("id", contractId)
      .is("deleted_at", null)
      .maybeSingle();

    if (error) {
      if (isMissingColumnError(error)) return null;
      throw mapPostgresError(error);
    }
    if (!data) return null;

    const row = data as ContractBillingRow;
    const previousPaid = Number(row.amount_paid ?? 0);
    const newPaid = toNumber(previousPaid + abonoAmount);
    return snapshotFromBillingRow(row, newPaid);
  } catch (error) {
    if (isMissingColumnError(error)) return null;
    throw error;
  }
}

async function readContractBillingForRefund(
  supabase: Awaited<ReturnType<typeof createClient>>,
  contractId: string,
  refundAmount: number,
): Promise<ContractBillingSnapshot | null> {
  try {
    const { data, error } = await supabase
      .from("contracts")
      .select(CONTRACT_BILLING_COLUMNS)
      .eq("id", contractId)
      .is("deleted_at", null)
      .maybeSingle();

    if (error) {
      if (isMissingColumnError(error)) return null;
      throw mapPostgresError(error);
    }
    if (!data) return null;

    const row = data as ContractBillingRow;
    const previousPaid = Number(row.amount_paid ?? 0);
    const newPaid = Math.max(0, toNumber(previousPaid - refundAmount));
    return snapshotFromBillingRow(row, newPaid);
  } catch (error) {
    if (isMissingColumnError(error)) return null;
    throw error;
  }
}

async function tryUpdateContractBilling(
  supabase: Awaited<ReturnType<typeof createClient>>,
  contractId: string,
  snapshot: ContractBillingSnapshot,
): Promise<boolean> {
  try {
    const dbClient = isSupabaseAdminConfigured()
      ? createAdminClient()
      : supabase;
    const { data: saved, error: updateError } = await dbClient
      .from("contracts")
      .update({
        amount_paid: snapshot.newPaid,
        balance_due: snapshot.balanceDue,
        payment_status: snapshot.paymentStatus,
      })
      .eq("id", contractId)
      .is("deleted_at", null)
      .select("id")
      .maybeSingle();

    if (updateError) {
      if (isMissingColumnError(updateError)) return false;
      throw mapPostgresError(updateError);
    }
    if (!saved) {
      throw new Error(
        "No se pudo actualizar el saldo del contrato al registrar el recibo.",
      );
    }
    return true;
  } catch (error) {
    if (isMissingColumnError(error)) return false;
    throw error;
  }
}

export type PaymentReceiptListItem = PaymentReceipt & {
  customerName: string;
  contractCode: string | null;
};

function mapReceiptListRow(row: unknown): PaymentReceiptListItem {
  const raw = row as PaymentReceipt & {
    customers?:
      | {
          first_name: string | null;
          last_name: string | null;
          company_name: string | null;
          customer_type: "PERSON" | "COMPANY" | null;
        }
      | Array<{
          first_name: string | null;
          last_name: string | null;
          company_name: string | null;
          customer_type: "PERSON" | "COMPANY" | null;
        }>
      | null;
    contracts?: { code: string | null } | Array<{ code: string | null }> | null;
  };
  const customer = firstRelation(raw.customers);
  const contract = firstRelation(raw.contracts);
  return {
    ...(raw as PaymentReceipt),
    customerName: customer
      ? getCustomerDisplayName({
          customer_type: customer.customer_type === "COMPANY" ? "COMPANY" : "PERSON",
          first_name: customer.first_name ?? "",
          last_name: customer.last_name ?? "",
          company_name: customer.company_name,
        })
      : "Cliente",
    contractCode: contract?.code ?? null,
  };
}

export async function listPaymentReceipts(
  params: Record<string, string | string[] | undefined> = {},
): Promise<ActionResult<PaginatedResult<PaymentReceiptListItem>>> {
  try {
    await assertAnyPermission(["finance.view", "finance.create"]);
    if (!isSupabaseConfigured()) {
      return actionError("Supabase no está configurado.");
    }

    const filters = paymentReceiptSearchSchema.parse({
      query: params.q,
      contractId: params.contractId,
      customerId: params.customerId,
      receiptKind: params.receiptKind,
      page: params.page,
      pageSize: params.pageSize,
    });

    const supabase = await createClient();

    let matchingCustomerIds: string[] | null = null;
    let matchingContractIds: string[] | null = null;
    if (filters.query) {
      const term = filters.query.trim();
      const [{ data: matchingCustomers }, { data: matchingContracts }] =
        await Promise.all([
          supabase
            .from("customers")
            .select("id")
            .is("deleted_at", null)
            .or(
              `first_name.ilike.%${term}%,last_name.ilike.%${term}%,company_name.ilike.%${term}%`,
            ),
          supabase
            .from("contracts")
            .select("id")
            .is("deleted_at", null)
            .ilike("code", `%${term}%`),
        ]);
      matchingCustomerIds = (matchingCustomers ?? []).map(
        (row) => (row as { id: string }).id,
      );
      matchingContractIds = (matchingContracts ?? []).map(
        (row) => (row as { id: string }).id,
      );
    }

    let query = supabase
      .from("payment_receipts")
      .select(
        "*, customers(first_name, last_name, company_name, customer_type), contracts(code)",
        { count: "exact" },
      )
      .is("deleted_at", null)
      .order("issued_at", { ascending: false });

    if (filters.contractId) query = query.eq("contract_id", filters.contractId);
    if (filters.customerId) query = query.eq("customer_id", filters.customerId);
    if (filters.receiptKind) query = query.eq("receipt_kind", filters.receiptKind);
    if (filters.query) {
      const term = filters.query.trim();
      const parts = [`code.ilike.%${term}%`, `concept.ilike.%${term}%`];
      if (matchingCustomerIds && matchingCustomerIds.length > 0) {
        parts.push(`customer_id.in.(${matchingCustomerIds.join(",")})`);
      }
      if (matchingContractIds && matchingContractIds.length > 0) {
        parts.push(`contract_id.in.(${matchingContractIds.join(",")})`);
      }
      query = query.or(parts.join(","));
    }

    const from = (filters.page - 1) * filters.pageSize;
    const to = from + filters.pageSize - 1;
    const { data, error, count } = await query.range(from, to);

    if (error) throw mapPostgresError(error);

    return actionSuccess({
      items: (data ?? []).map(mapReceiptListRow),
      total: count ?? 0,
      page: filters.page,
      pageSize: filters.pageSize,
      totalPages: Math.max(1, Math.ceil((count ?? 0) / filters.pageSize)),
    });
  } catch (error) {
    return actionError(toUserMessage(error));
  }
}

export async function getPaymentReceipt(
  id: string,
): Promise<ActionResult<PaymentReceipt>> {
  try {
    await assertAnyPermission(["finance.view", "finance.create"]);
    if (!isSupabaseConfigured()) {
      return actionError("Supabase no está configurado.");
    }

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("payment_receipts")
      .select("*")
      .eq("id", id)
      .is("deleted_at", null)
      .maybeSingle();

    if (error) throw mapPostgresError(error);
    if (!data) return actionError("Recibo no encontrado.");

    return actionSuccess(data as PaymentReceipt);
  } catch (error) {
    return actionError(toUserMessage(error));
  }
}

export type CustomerContractCredit = {
  id: string;
  code: string;
  credit: number;
};

/** Contratos del mismo cliente con saldo a favor (balance negativo). */
export async function listCustomerContractCredits(
  customerId: string,
  excludeContractId: string,
): Promise<ActionResult<CustomerContractCredit[]>> {
  try {
    await assertAnyPermission(["finance.create", "finance.view"]);
    if (!isSupabaseConfigured() || !customerId) return actionSuccess([]);
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("contracts")
      .select("id, code, balance_due")
      .eq("customer_id", customerId)
      .neq("id", excludeContractId)
      .is("deleted_at", null)
      .lt("balance_due", -0.009)
      .order("code", { ascending: false });
    if (error) throw mapPostgresError(error);
    const items = ((data ?? []) as Array<{
      id: string;
      code: string;
      balance_due: number;
    }>).map((row) => ({
      id: row.id,
      code: row.code,
      credit: Math.abs(Number(row.balance_due)),
    }));
    return actionSuccess(items);
  } catch (error) {
    return actionError(toUserMessage(error));
  }
}

/**
 * Mueve saldo a favor de un contrato cerrado al saldo pendiente de otro
 * del mismo cliente (cambio de vehículo). No crea ingreso nuevo: el dinero
 * ya entró en el contrato de origen.
 */
export async function applyContractCredit(
  formData: FormData,
): Promise<ActionResult<{ code: string; amount: number }>> {
  try {
    const { user } = await assertPermission("finance.create");
    if (!isSupabaseConfigured()) {
      return actionError("Supabase no está configurado.");
    }

    const sourceId = String(formData.get("sourceContractId") ?? "").trim();
    const targetId = String(formData.get("targetContractId") ?? "").trim();
    const requested = Number(String(formData.get("amount") ?? "").replace(",", "."));
    if (!sourceId || !targetId || sourceId === targetId) {
      return actionError("Elija el contrato con saldo a favor.");
    }
    if (!Number.isFinite(requested) || requested <= 0) {
      return actionError("Indique un monto mayor a cero.");
    }

    const supabase = await createClient();
    const writer = isSupabaseAdminConfigured()
      ? createAdminClient()
      : supabase;

    const { data: rows, error: loadError } = await writer
      .from("contracts")
      .select(
        "id, code, customer_id, vehicle_id, reservation_id, status, total, amount_paid, balance_due, payment_status, notes",
      )
      .in("id", [sourceId, targetId])
      .is("deleted_at", null);
    if (loadError) throw mapPostgresError(loadError);

    const list = (rows ?? []) as Array<{
      id: string;
      code: string;
      customer_id: string;
      vehicle_id: string;
      reservation_id: string;
      status: string;
      total: number;
      amount_paid: number;
      balance_due: number;
      payment_status: string;
      notes: string | null;
    }>;
    const source = list.find((row) => row.id === sourceId);
    const target = list.find((row) => row.id === targetId);
    if (!source || !target) return actionError("Contrato no encontrado.");
    if (source.customer_id !== target.customer_id) {
      return actionError("El saldo a favor es de otro cliente.");
    }
    if (target.status === "CANCELLED") {
      return actionError("No se puede abonar un contrato anulado.");
    }

    const creditCents = Math.max(0, -toCents(source.balance_due));
    const pending = displayBalanceDue({
      total: Number(target.total ?? 0),
      amountPaid: target.amount_paid,
      balanceDue: target.balance_due,
      paymentStatus: target.payment_status,
    });
    const pendingCents = Math.max(0, toCents(pending));
    if (creditCents <= 2) {
      return actionError("Ese contrato ya no tiene saldo a favor.");
    }
    if (pendingCents <= 2) {
      return actionError("Este contrato no tiene saldo pendiente.");
    }

    const applyCents = Math.min(creditCents, pendingCents, toCents(requested));
    if (applyCents <= 0) return actionError("El monto no puede aplicarse.");
    const apply = applyCents / 100;

    // Move the stored saldo only. Never re-derive days or the daily rate.
    const previousPaid = Number(target.amount_paid ?? 0);
    const billing: ContractBillingSnapshot = {
      owed: settleCents(previousPaid + pending),
      previousPaid,
      newPaid: settleCents(previousPaid + apply),
      balanceDue: settleCents(pending - apply),
      paymentStatus: pending - apply <= 0.009 ? "PAID" : "PARTIAL",
    };

    const sourceBalance = settleCents(Number(source.balance_due) + apply);
    const sourcePaid = Math.max(
      0,
      settleCents(Number(source.amount_paid) - apply),
    );
    const stamp = `[Saldo a favor] Se trasladan ${formatMoney(apply)} a ${target.code}.`;
    const sourceNotes = source.notes?.trim()
      ? `${source.notes.trim()}\n${stamp}`
      : stamp;

    const { data: sourceSaved, error: sourceError } = await writer
      .from("contracts")
      .update({
        amount_paid: sourcePaid,
        balance_due: sourceBalance,
        payment_status: "PAID",
        notes: sourceNotes,
        updated_at: new Date().toISOString(),
      })
      .eq("id", sourceId)
      .is("deleted_at", null)
      .select("id")
      .maybeSingle();
    if (sourceError) throw mapPostgresError(sourceError);
    if (!sourceSaved) {
      return actionError("No se pudo descontar el saldo a favor.");
    }

    const concept = `Saldo a favor ${source.code}`;
    const notes = `Traslado de saldo a favor desde ${source.code} hacia ${target.code}. No es un cobro nuevo.`;
    const { data: receipt, error: receiptError } = await writer
      .from("payment_receipts")
      .insert({
        customer_id: target.customer_id,
        contract_id: targetId,
        reservation_id: target.reservation_id,
        amount: apply,
        payment_method: "TRANSFER",
        concept,
        balance_remaining: billing.balanceDue,
        notes,
        receipt_kind: "PAYMENT",
        created_by: user.id,
      })
      .select("id, code")
      .single();
    if (receiptError) {
      await writer
        .from("contracts")
        .update({
          amount_paid: source.amount_paid,
          balance_due: source.balance_due,
          payment_status: source.payment_status,
          notes: source.notes,
        })
        .eq("id", sourceId)
        .is("deleted_at", null);
      throw mapPostgresError(receiptError);
    }

    try {
      await tryUpdateContractBilling(supabase, targetId, billing);
    } catch (billingError) {
      await writer
        .from("payment_receipts")
        .update({ deleted_at: new Date().toISOString() })
        .eq("id", (receipt as { id: string }).id)
        .is("deleted_at", null);
      await writer
        .from("contracts")
        .update({
          amount_paid: source.amount_paid,
          balance_due: source.balance_due,
          payment_status: source.payment_status,
          notes: source.notes,
        })
        .eq("id", sourceId)
        .is("deleted_at", null);
      throw billingError;
    }

    const receiptRow = receipt as { id: string; code: string };
    await writeAuditLog({
      userId: user.id,
      action: "receipt.credit_transfer",
      entityType: "payment_receipt",
      entityId: receiptRow.id,
      metadata: {
        code: receiptRow.code,
        amount: apply,
        sourceContractId: sourceId,
        targetContractId: targetId,
      },
    });

    revalidatePath("/dashboard/recibos");
    revalidatePath("/dashboard/contratos");
    revalidatePath(`/dashboard/contratos/${sourceId}`);
    revalidatePath(`/dashboard/contratos/${targetId}`);

    return actionSuccess({ code: receiptRow.code, amount: apply });
  } catch (error) {
    return actionError(toUserMessage(error));
  }
}

export async function createPaymentReceipt(
  formData: FormData,
): Promise<ActionResult<{ id: string; code: string }>> {
  try {
    const { user } = await assertPermission("finance.create");
    if (!isSupabaseConfigured()) {
      return actionError("Supabase no está configurado.");
    }

    const parsed = paymentReceiptSchema.safeParse(parseReceiptForm(formData));
    if (!parsed.success) {
      return actionError(formatZodIssues(parsed.error));
    }

    const input = parsed.data;
    const supabase = await createClient();
    const writer = isSupabaseAdminConfigured()
      ? createAdminClient()
      : supabase;

    let customerId = input.customerId ?? null;
    let reservationId = input.reservationId ?? null;
    let vehicleId: string | null = null;
    let contractTotal = 0;

    if (input.contractId) {
      const { data: contract, error: contractError } = await supabase
        .from("contracts")
        .select("id, customer_id, vehicle_id, reservation_id, total, code")
        .eq("id", input.contractId)
        .is("deleted_at", null)
        .maybeSingle();

      if (contractError) throw mapPostgresError(contractError);
      if (!contract) return actionError("Contrato no encontrado.");

      const c = contract as {
        id: string;
        customer_id: string;
        vehicle_id: string;
        reservation_id: string;
        total: number;
        code: string;
      };

      customerId = customerId ?? c.customer_id;
      reservationId = reservationId ?? c.reservation_id;
      vehicleId = c.vehicle_id;
      contractTotal = Number(c.total ?? 0);
    }

    if (!customerId) {
      return actionError("Debe indicar el cliente o un contrato.");
    }

    const billing = input.contractId
      ? await readContractBilling(supabase, input.contractId, input.amount)
      : null;

    const balanceRemaining =
      billing?.balanceDue ??
      (input.contractId
        ? Math.max(0, toNumber(contractTotal - input.amount))
        : 0);

    const { data: receipt, error: receiptError } = await writer
      .from("payment_receipts")
      .insert({
        customer_id: customerId,
        contract_id: input.contractId ?? null,
        reservation_id: reservationId,
        amount: input.amount,
        payment_method: input.paymentMethod,
        concept: input.concept,
        balance_remaining: balanceRemaining,
        notes: input.notes ?? null,
        receipt_kind: input.receiptKind ?? "PAYMENT",
        created_by: user.id,
      })
      .select("id, code")
      .single();

    if (receiptError) throw mapPostgresError(receiptError);

    const receiptRow = receipt as { id: string; code: string };

    if (input.contractId && billing) {
      await tryUpdateContractBilling(supabase, input.contractId, billing);
    }

    let incomeId: string | null = null;
    if (input.createIncome) {
      const today = appTodayDateString();
      const incomePayload: Record<string, unknown> = {
        type: input.incomeType,
        amount: input.amount,
        transaction_date: today,
        vehicle_id: vehicleId,
        reservation_id: reservationId,
        contract_id: input.contractId ?? null,
        customer_id: customerId,
        payment_method: input.paymentMethod,
        deposit_status: input.incomeType === "DEPOSIT" ? "RECEIVED" : null,
        reference: receiptRow.code,
        notes: input.notes ?? `Abono ${receiptRow.code} — ${input.concept}`,
        created_by: user.id,
      };

      const withReceipt = { ...incomePayload, receipt_id: receiptRow.id };
      let incomeRes = await writer
        .from("income_transactions")
        .insert(withReceipt)
        .select("id")
        .single();

      if (incomeRes.error && isMissingColumnError(incomeRes.error)) {
        incomeRes = await writer
          .from("income_transactions")
          .insert(incomePayload)
          .select("id")
          .single();
      }

      if (incomeRes.error) throw mapPostgresError(incomeRes.error);
      incomeId = (incomeRes.data as { id: string }).id;

      await writer
        .from("payment_receipts")
        .update({ income_id: incomeId })
        .eq("id", receiptRow.id);
    }

    await writeAuditLog({
      userId: user.id,
      action: "receipt.create",
      entityType: "payment_receipt",
      entityId: receiptRow.id,
      metadata: {
        code: receiptRow.code,
        amount: input.amount,
        contractId: input.contractId,
        incomeId,
      },
    });

    revalidatePath("/dashboard/recibos");
    revalidatePath("/dashboard/ingresos");
    revalidatePath("/dashboard/finanzas");
    if (input.contractId) {
      revalidatePath(`/dashboard/contratos/${input.contractId}`);
    }
    revalidatePath("/dashboard/contratos");

    return actionSuccess({ id: receiptRow.id, code: receiptRow.code });
  } catch (error) {
    return actionError(toUserMessage(error));
  }
}

export async function createPaymentRefund(
  formData: FormData,
): Promise<ActionResult<{ id: string; code: string }>> {
  try {
    const { user } = await assertPermission("finance.create");
    if (!isSupabaseConfigured()) {
      return actionError("Supabase no está configurado.");
    }

    const parsed = paymentRefundSchema.safeParse({
      ...parseReceiptForm(formData),
      receiptKind: "REFUND",
      createIncome: "false",
    });
    if (!parsed.success) {
      return actionError(formatZodIssues(parsed.error));
    }

    const input = parsed.data;
    if (!input.contractId) {
      return actionError("La devolución debe estar vinculada a un contrato.");
    }

    const supabase = await createClient();
    const writer = isSupabaseAdminConfigured()
      ? createAdminClient()
      : supabase;
    const { data: contract, error: contractError } = await supabase
      .from("contracts")
      .select("id, customer_id, vehicle_id, reservation_id, total, code, amount_paid")
      .eq("id", input.contractId)
      .is("deleted_at", null)
      .maybeSingle();

    if (contractError) throw mapPostgresError(contractError);
    if (!contract) return actionError("Contrato no encontrado.");

    const c = contract as {
      id: string;
      customer_id: string;
      reservation_id: string;
      amount_paid?: number | null;
    };

    const previousPaid = Number(c.amount_paid ?? 0);
    if (input.amount > previousPaid) {
      return actionError(
        `La devolución no puede superar lo abonado (${formatMoney(previousPaid)}).`,
      );
    }

    const customerId = input.customerId ?? c.customer_id;
    const billing = await readContractBillingForRefund(
      supabase,
      input.contractId,
      input.amount,
    );

    const balanceRemaining = billing?.balanceDue ?? 0;

    const insertPayload: Record<string, unknown> = {
      customer_id: customerId,
      contract_id: input.contractId,
      reservation_id: input.reservationId ?? c.reservation_id,
      amount: input.amount,
      payment_method: input.paymentMethod,
      concept: input.concept,
      balance_remaining: balanceRemaining,
      notes: input.notes ?? null,
      receipt_kind: "REFUND",
      created_by: user.id,
    };

    let receiptRes = await writer
      .from("payment_receipts")
      .insert(insertPayload)
      .select("id, code")
      .single();

    if (receiptRes.error && isMissingColumnError(receiptRes.error)) {
      delete insertPayload.receipt_kind;
      receiptRes = await writer
        .from("payment_receipts")
        .insert(insertPayload)
        .select("id, code")
        .single();
    }

    if (receiptRes.error) throw mapPostgresError(receiptRes.error);
    const receiptRow = receiptRes.data as { id: string; code: string };

    if (billing) {
      await tryUpdateContractBilling(supabase, input.contractId, billing);
    }

    await writeAuditLog({
      userId: user.id,
      action: "receipt.refund",
      entityType: "payment_receipt",
      entityId: receiptRow.id,
      metadata: {
        code: receiptRow.code,
        amount: input.amount,
        contractId: input.contractId,
      },
    });

    revalidatePath("/dashboard/recibos");
    revalidatePath("/dashboard/ingresos");
    revalidatePath("/dashboard/finanzas");
    revalidatePath(`/dashboard/contratos/${input.contractId}`);
    revalidatePath("/dashboard/contratos");

    return actionSuccess({ id: receiptRow.id, code: receiptRow.code });
  } catch (error) {
    return actionError(toUserMessage(error));
  }
}

export async function getReceiptWhatsAppLink(
  id: string,
): Promise<ActionResult<{ url: string }>> {
  try {
    await assertAnyPermission(["finance.view", "finance.create"]);
    if (!isSupabaseConfigured()) {
      return actionError("Supabase no está configurado.");
    }

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("payment_receipts")
      .select(
        "code, amount, concept, receipt_kind, customers(first_name, last_name, phone, whatsapp, company_name, customer_type)",
      )
      .eq("id", id)
      .is("deleted_at", null)
      .maybeSingle();

    if (error) throw mapPostgresError(error);
    if (!data) return actionError("Recibo no encontrado.");

    const row = data as unknown as {
      code: string;
      amount: number;
      concept: string;
      receipt_kind?: "PAYMENT" | "REFUND";
      customers:
        | {
            first_name: string;
            last_name: string;
            phone: string | null;
            whatsapp: string | null;
            company_name: string | null;
            customer_type: "PERSON" | "COMPANY" | null;
          }
        | Array<{
            first_name: string;
            last_name: string;
            phone: string | null;
            whatsapp: string | null;
            company_name: string | null;
            customer_type: "PERSON" | "COMPANY" | null;
          }>;
    };

    const customer = firstRelation(row.customers);
    if (!customer) {
      return actionError("No se encontró el cliente asociado al recibo.");
    }

    const phone = customer.whatsapp || customer.phone;
    if (!phone?.trim()) {
      return actionError(
        "El cliente no tiene teléfono o WhatsApp registrado. Actualice los datos del cliente.",
      );
    }

    const pdfUrl = buildReceiptPdfShareUrl(id);

    const message = buildPaymentReceiptWhatsAppMessage({
      customerName: getCustomerDisplayName({
        customer_type: customer.customer_type ?? "PERSON",
        first_name: customer.first_name,
        last_name: customer.last_name,
        company_name: customer.company_name,
      }),
      receiptCode: row.code,
      amountLabel: formatMoney(row.amount),
      concept: row.concept,
      pdfUrl,
      receiptKind: row.receipt_kind ?? "PAYMENT",
    });

    return actionSuccess({ url: buildWaMeLink(phone, message) });
  } catch (error) {
    return actionError(toUserMessage(error));
  }
}

export async function getPaymentReceiptPdfData(
  receiptId: string,
  options?: { publicAccess?: boolean },
): Promise<PaymentReceiptPdfProps | null> {
  if (!isSupabaseConfigured()) return null;

  const useAdmin = Boolean(options?.publicAccess) && isSupabaseAdminConfigured();
  const supabase: SupabaseClient = useAdmin
    ? createAdminClient()
    : await createClient();

  const { data } = await supabase
    .from("payment_receipts")
    .select(
      "*, customers(first_name, last_name, phone, identification, dui, passport, company_name, customer_type), contracts(code, total, amount_paid, vehicles(brand, model, plate))",
    )
    .eq("id", receiptId)
    .is("deleted_at", null)
    .maybeSingle();

  if (!data) return null;

  const { data: settings } = await supabase
    .from("business_settings")
    .select("*")
    .limit(1)
    .maybeSingle();

  let receivedByName: string | null = null;
  if (!useAdmin) {
    const {
      data: { user: authUser },
    } = await supabase.auth.getUser();
    if (authUser) {
      const { data: profile } = await supabase
        .from("profiles")
        .select("first_name, last_name")
        .eq("id", authUser.id)
        .maybeSingle();
      if (profile) {
        const p = profile as { first_name: string; last_name: string };
        receivedByName = `${p.first_name} ${p.last_name}`.trim();
      }
    }
  }

  if (!receivedByName && data.created_by) {
    const { data: creator } = await supabase
      .from("profiles")
      .select("first_name, last_name")
      .eq("id", data.created_by as string)
      .maybeSingle();
    if (creator) {
      const p = creator as { first_name: string; last_name: string };
      receivedByName = `${p.first_name} ${p.last_name}`.trim();
    }
  }

  const row = data as PaymentReceipt & {
    customers: {
      first_name: string;
      last_name: string;
      phone: string | null;
      identification?: string | null;
      dui?: string | null;
      passport?: string | null;
    };
    contracts: {
      code: string;
      total?: number | null;
      amount_paid?: number | null;
      vehicles?: { brand: string; model: string; plate: string } | null;
    } | null;
    reservations: { code: string } | null;
  };

  const settingsRow = settings as {
    business_name?: string;
    address?: string;
    phone?: string;
    email?: string;
    whatsapp?: string;
    policies?: Record<string, unknown> | null;
  } | null;

  const policies = settingsRow?.policies ?? {};
  const templateImageUrl =
    typeof policies.receiptTemplateUrl === "string"
      ? policies.receiptTemplateUrl
      : null;

  const method = row.payment_method as PaymentMethod;
  const receiptKind =
    (row as PaymentReceipt & { receipt_kind?: "PAYMENT" | "REFUND" })
      .receipt_kind ?? "PAYMENT";

  const idDoc =
    row.customers.dui ||
    row.customers.passport ||
    row.customers.identification ||
    null;
  const vehicle = row.contracts?.vehicles;
  const vehicleLabel = vehicle
    ? `${vehicle.brand} ${vehicle.model}`.trim()
    : null;

  const { amountToSpanishUsd, resolvePdfBusinessContact } = await import(
    "@/lib/contracts/oldes-terms"
  );
  const contact = resolvePdfBusinessContact(settingsRow);

  return {
    businessName: contact.businessName,
    businessAddress: contact.businessAddress,
    businessPhone: contact.businessPhone,
    businessEmail: contact.businessEmail,
    businessWhatsapp: contact.businessWhatsapp,
    businessWebsite: contact.businessWebsite,
    contactPhone: contact.businessWhatsapp || contact.businessPhone,
    receiptCode: row.code,
    issuedAtLabel: formatAppDate(row.issued_at),
    customerName: getCustomerDisplayName({
      customer_type: (row.customers as { customer_type?: "PERSON" | "COMPANY" | null }).customer_type ?? "PERSON",
      first_name: row.customers.first_name,
      last_name: row.customers.last_name,
      company_name: (row.customers as { company_name?: string | null }).company_name ?? null,
    }),
    customerPhone: row.customers.phone,
    customerIdentification: idDoc,
    concept: row.concept,
    amount: Number(row.amount),
    amountInWords: amountToSpanishUsd(Number(row.amount)),
    paymentMethodLabel: PAYMENT_METHOD_LABELS[method] ?? method,
    paymentMethod: method,
    contractCode: row.contracts?.code ?? null,
    reservationCode: null,
    vehicleLabel,
    plate: vehicle?.plate ?? null,
    accountTotal:
      row.contracts?.total != null ? Number(row.contracts.total) : null,
    balanceRemaining: Number(row.balance_remaining ?? 0),
    notes: row.notes,
    receiptKind,
    templateImageUrl,
    receivedByName,
  };
}

export async function updatePaymentReceiptMeta(
  id: string,
  formData: FormData,
): Promise<ActionResult<{ id: string }>> {
  try {
    const { user } = await assertPermission("finance.edit");
    if (!isSupabaseConfigured()) {
      return actionError("Supabase no está configurado.");
    }

    const concept = String(formData.get("concept") ?? "").trim();
    const notesRaw = formData.get("notes");
    const paymentMethod = String(formData.get("paymentMethod") ?? "").trim();

    if (!concept) return actionError("Concepto requerido.");
    if (!["CASH", "CARD", "TRANSFER", "CHECK", "OTHER"].includes(paymentMethod)) {
      return actionError("Método de pago inválido.");
    }

    const supabase = await createClient();
    const dbClient = isSupabaseAdminConfigured()
      ? createAdminClient()
      : supabase;

    const { data: existing, error: existingError } = await supabase
      .from("payment_receipts")
      .select("id, contract_id")
      .eq("id", id)
      .is("deleted_at", null)
      .maybeSingle();

    if (existingError) throw mapPostgresError(existingError);
    if (!existing) return actionError("Recibo no encontrado.");

    const { error } = await dbClient
      .from("payment_receipts")
      .update({
        concept,
        payment_method: paymentMethod,
        notes: notesRaw != null ? String(notesRaw).trim() || null : null,
      })
      .eq("id", id)
      .is("deleted_at", null);

    if (error) throw mapPostgresError(error);

    await writeAuditLog({
      userId: user.id,
      action: "receipt.update_meta",
      entityType: "payment_receipt",
      entityId: id,
    });

    revalidatePath("/dashboard/recibos");
    revalidatePath("/dashboard/ingresos");
    revalidatePath("/dashboard/contratos");
    const contractId = (existing as { contract_id?: string | null }).contract_id;
    if (contractId) revalidatePath(`/dashboard/contratos/${contractId}`);
    return actionSuccess({ id });
  } catch (error) {
    return actionError(toUserMessage(error));
  }
}

/**
 * Anula un recibo (soft-delete) y revierte contrato + ingreso ligado.
 * Para corregir un monto: anule y registre un recibo nuevo.
 */
export async function voidPaymentReceipt(
  id: string,
): Promise<ActionResult<void>> {
  try {
    const { user } = await assertPermission("finance.delete");
    if (!isSupabaseConfigured()) {
      return actionError("Supabase no está configurado.");
    }

    const supabase = await createClient();
    const dbClient = isSupabaseAdminConfigured()
      ? createAdminClient()
      : supabase;

    const { data: existing, error: existingError } = await supabase
      .from("payment_receipts")
      .select("id, code, amount, contract_id, income_id, receipt_kind, notes")
      .eq("id", id)
      .is("deleted_at", null)
      .maybeSingle();

    if (existingError) throw mapPostgresError(existingError);
    if (!existing) {
      return actionError("No se encontró el recibo a anular.");
    }

    const receipt = existing as {
      id: string;
      code: string;
      amount: number;
      contract_id: string | null;
      income_id: string | null;
      receipt_kind?: "PAYMENT" | "REFUND" | null;
      notes?: string | null;
    };

    const kind = receipt.receipt_kind === "REFUND" ? "REFUND" : "PAYMENT";
    const amount = Number(receipt.amount ?? 0);

    const creditSourceCode = receipt.notes?.match(
      /desde (CTR-[\w-]+) hacia/,
    )?.[1];
    // Credit transfers move stored saldo only. Never re-derive days.
    if (creditSourceCode && amount > 0) {
      if (!receipt.contract_id) {
        return actionError("El traslado de saldo no tiene contrato destino.");
      }
      const { data: sourceRow, error: sourceLoadError } = await dbClient
        .from("contracts")
        .select("id, amount_paid, balance_due")
        .eq("code", creditSourceCode)
        .is("deleted_at", null)
        .maybeSingle();
      if (sourceLoadError) throw mapPostgresError(sourceLoadError);
      const sourceCredit = sourceRow as {
        id: string;
        amount_paid: number;
        balance_due: number;
      } | null;
      if (!sourceCredit) {
        return actionError(
          "No se encontró el contrato de origen para devolver el saldo a favor.",
        );
      }

      const { data: targetRow, error: targetLoadError } = await dbClient
        .from("contracts")
        .select("id, amount_paid, balance_due")
        .eq("id", receipt.contract_id)
        .is("deleted_at", null)
        .maybeSingle();
      if (targetLoadError) throw mapPostgresError(targetLoadError);
      const targetCredit = targetRow as {
        id: string;
        amount_paid: number;
        balance_due: number;
      } | null;
      if (!targetCredit) {
        return actionError("No se encontró el contrato destino del traslado.");
      }

      const restoredPaid = Math.max(
        0,
        settleCents(Number(targetCredit.amount_paid) - amount),
      );
      const restoredBalance = settleCents(Number(targetCredit.balance_due) + amount);
      requireSaved(
        await dbClient
          .from("contracts")
          .update({
            amount_paid: restoredPaid,
            balance_due: restoredBalance,
            payment_status:
              restoredBalance <= 0.009
                ? "PAID"
                : restoredPaid > 0
                  ? "PARTIAL"
                  : "PENDING",
          })
          .eq("id", targetCredit.id)
          .is("deleted_at", null)
          .select("id")
          .maybeSingle(),
        "No se pudo revertir el saldo del contrato destino.",
      );
      requireSaved(
        await dbClient
          .from("contracts")
          .update({
            amount_paid: settleCents(Number(sourceCredit.amount_paid) + amount),
            balance_due: settleCents(Number(sourceCredit.balance_due) - amount),
            payment_status: "PAID",
          })
          .eq("id", sourceCredit.id)
          .is("deleted_at", null)
          .select("id")
          .maybeSingle(),
        "No se pudo devolver el saldo a favor al contrato de origen.",
      );
    } else if (receipt.contract_id && amount > 0) {
      // PAYMENT void ⇒ decrease paid (refund helper).
      // REFUND void ⇒ increase paid again (abono helper).
      const billing =
        kind === "REFUND"
          ? await readContractBilling(supabase, receipt.contract_id, amount)
          : await readContractBillingForRefund(
              supabase,
              receipt.contract_id,
              amount,
            );
      if (billing) {
        await tryUpdateContractBilling(supabase, receipt.contract_id, billing);
      }
    }

    const now = new Date().toISOString();

    requireSaved(
      await dbClient
        .from("payment_receipts")
        .update({ deleted_at: now })
        .eq("id", id)
        .is("deleted_at", null)
        .select("id")
        .maybeSingle(),
      "No se pudo anular el recibo. Recargue e intente de nuevo.",
    );

    const incomeIds = new Set<string>();
    if (receipt.income_id) incomeIds.add(receipt.income_id);

    const { data: linkedIncomes } = await dbClient
      .from("income_transactions")
      .select("id")
      .eq("receipt_id", id)
      .is("deleted_at", null);

    for (const row of (linkedIncomes ?? []) as Array<{ id: string }>) {
      incomeIds.add(row.id);
    }

    if (incomeIds.size > 0) {
      const { data: voidedIncome, error: incomeError } = await dbClient
        .from("income_transactions")
        .update({ deleted_at: now })
        .in("id", [...incomeIds])
        .is("deleted_at", null)
        .select("id");
      if (incomeError) throw mapPostgresError(incomeError);
      if (!voidedIncome?.length) {
        throw new Error(
          "El recibo se anuló, pero no se pudo anular el ingreso ligado. Revise Ingresos.",
        );
      }
    }

    await writeAuditLog({
      userId: user.id,
      action: "receipt.void",
      entityType: "payment_receipt",
      entityId: id,
      metadata: {
        code: receipt.code,
        kind,
        amount,
        contractId: receipt.contract_id,
      },
    });

    revalidatePath("/dashboard/recibos");
    revalidatePath("/dashboard/ingresos");
    revalidatePath("/dashboard/finanzas");
    revalidatePath("/dashboard/contratos");
    if (receipt.contract_id) {
      revalidatePath(`/dashboard/contratos/${receipt.contract_id}`);
    }
    return actionSuccess(undefined as void);
  } catch (error) {
    return actionError(toUserMessage(error));
  }
}
