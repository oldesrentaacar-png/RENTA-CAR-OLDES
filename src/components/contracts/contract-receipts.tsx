"use client";

import { announceError, announceSuccess } from "@/lib/ui/announce";

import { useRouter } from "next/navigation";
import { useState } from "react";

import {
  applyContractCredit,
  createPaymentReceipt,
  createPaymentRefund,
  getReceiptWhatsAppLink,
  voidPaymentReceipt,
  type CustomerContractCredit,
} from "@/app/dashboard/recibos/actions";
import { SubmitButton } from "@/components/forms/submit-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { formatAppDate } from "@/lib/dates";
import { PAYMENT_METHOD_LABELS } from "@/lib/labels";
import { formatMoney } from "@/lib/money";
import { receiptPdfHref } from "@/lib/pdf/pdf-cache";
import type { PaymentReceipt } from "@/types/database";

type ContractReceiptsSectionProps = {
  contractId: string;
  customerId: string;
  canCreate: boolean;
  canVoid?: boolean;
  receipts: PaymentReceipt[];
  amountPaid?: number;
  balanceDue?: number;
  total?: number;
  credits?: CustomerContractCredit[];
};

const PAYMENT_OPTIONS = [
  { value: "CASH", label: PAYMENT_METHOD_LABELS.CASH },
  { value: "CARD", label: PAYMENT_METHOD_LABELS.CARD },
  { value: "TRANSFER", label: PAYMENT_METHOD_LABELS.TRANSFER },
];

function receiptKindLabel(kind?: PaymentReceipt["receipt_kind"]) {
  return kind === "REFUND" ? "Devolución" : "Abono";
}

export function ContractReceiptsSection({
  contractId,
  customerId,
  canCreate,
  canVoid = false,
  receipts,
  amountPaid,
  balanceDue,
  total,
  credits = [],
}: ContractReceiptsSectionProps) {
  const router = useRouter();
  const [error, setErrorState] = useState<string | null>(null);
  const setError = (value: string | null) => {
    setErrorState(value);
    if (value) announceError(value);
  };
  const [message, setMessage] = useState<string | null>(null);
  const [showRefundForm, setShowRefundForm] = useState(false);
  const [voidingId, setVoidingId] = useState<string | null>(null);

  async function handleCreatePayment(formData: FormData) {
    setError(null);
    setMessage(null);
    formData.set("contractId", contractId);
    formData.set("customerId", customerId);
    formData.set("createIncome", "true");
    formData.set("incomeType", "RENTAL");

    let result;
    try {
      result = await createPaymentReceipt(formData);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo registrar el abono. Revise el monto e intente de nuevo.");
      return;
    }
    if (!result.success) {
      setError(result.error);
      return;
    }
    setMessage(`Recibo ${result.data.code} registrado.`);
    announceSuccess(`Recibo ${result.data.code} registrado.`);
    router.refresh();
  }

  async function handleApplyCredit(formData: FormData) {
    setError(null);
    setMessage(null);
    formData.set("targetContractId", contractId);
    let result;
    try {
      result = await applyContractCredit(formData);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "No se pudo aplicar el saldo a favor.",
      );
      return;
    }
    if (!result.success) {
      setError(result.error);
      return;
    }
    setMessage(
      `Recibo ${result.data.code}: se abonaron ${formatMoney(result.data.amount)} del saldo a favor.`,
    );
    announceSuccess(`Saldo a favor aplicado en ${result.data.code}.`);
    router.refresh();
  }

  async function handleCreateRefund(formData: FormData) {
    setError(null);
    setMessage(null);
    formData.set("contractId", contractId);
    formData.set("customerId", customerId);

    let result;
    try {
      result = await createPaymentRefund(formData);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo registrar la devolución. Intente de nuevo.");
      return;
    }
    if (!result.success) {
      setError(result.error);
      return;
    }
    setMessage(`Devolución ${result.data.code} registrada.`);
    announceSuccess(`Devolución ${result.data.code} registrada.`);
    setShowRefundForm(false);
    router.refresh();
  }

  async function handleWhatsApp(receiptId: string) {
    setError(null);
    let result;
    try {
      result = await getReceiptWhatsAppLink(receiptId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo abrir WhatsApp. Intente de nuevo.");
      return;
    }
    if (!result.success) {
      setError(result.error);
      return;
    }
    window.open(result.data.url, "_blank");
  }

  async function handleVoid(receipt: PaymentReceipt) {
    const ok = window.confirm(
      `¿Anular el recibo ${receipt.code}?\n\nSe revertirá el saldo del contrato y el ingreso ligado.`,
    );
    if (!ok) return;
    setVoidingId(receipt.id);
    setError(null);
    let result;
    try {
      result = await voidPaymentReceipt(receipt.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo anular el recibo. Intente de nuevo.");
      return;
    } finally {
      setVoidingId(null);
    }
    if (!result.success) {
      setError(result.error);
      return;
    }
    setMessage(`Recibo ${receipt.code} anulado.`);
    announceSuccess(`Recibo ${receipt.code} anulado.`);
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Abonos / Devoluciones</CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        {(amountPaid !== undefined || balanceDue !== undefined) && (
          <div className="grid gap-2 text-sm sm:grid-cols-3">
            {total !== undefined ? (
              <p>
                <span className="text-muted">Total contrato:</span>{" "}
                {formatMoney(total)}
              </p>
            ) : null}
            {amountPaid !== undefined ? (
              <p>
                <span className="text-muted">Abonado:</span>{" "}
                {formatMoney(amountPaid)}
              </p>
            ) : null}
            {balanceDue !== undefined ? (
              <p className="sm:col-span-3 rounded-xl border-2 border-border bg-white px-4 py-3">
                <span className="block text-sm font-medium text-muted">
                  Saldo pendiente
                </span>
                <span className="text-3xl font-semibold tracking-tight text-foreground">
                  {formatMoney(balanceDue)}
                </span>
              </p>
            ) : null}
          </div>
        )}

        {error ? (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {error}
          </div>
        ) : null}
        {message ? (
          <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
            {message}
          </div>
        ) : null}

        {canCreate && credits.length > 0 && (balanceDue ?? 0) > 0.009 ? (
          <form
            action={handleApplyCredit}
            className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4"
          >
            <p className="text-sm font-semibold text-emerald-950">
              Abonar con saldo a favor
            </p>
            <p className="text-xs text-emerald-900">
              El cliente ya pagó otro contrato (por ejemplo al cambiar de
              vehículo). Esto pasa ese crédito a este saldo. No es un cobro
              nuevo.
            </p>
            <Select
              name="sourceContractId"
              label="Contrato con saldo a favor"
              defaultValue={credits[0]?.id ?? ""}
              options={credits.map((credit) => ({
                value: credit.id,
                label: `${credit.code} · ${formatMoney(credit.credit)} a favor`,
              }))}
            />
            <Input
              name="amount"
              label="Monto a pasar (USD)"
              type="number"
              min="0.01"
              step="0.01"
              defaultValue={String(
                Math.min(credits[0]?.credit ?? 0, balanceDue ?? 0),
              )}
              required
            />
            <SubmitButton>Aplicar saldo a favor</SubmitButton>
          </form>
        ) : null}

        {receipts.length === 0 ? (
          <p className="text-sm text-muted">
            Aún no hay abonos ni devoluciones registrados para este contrato.
          </p>
        ) : (
          <ul className="space-y-3">
            {receipts.map((receipt) => {
              const isRefund = receipt.receipt_kind === "REFUND";
              return (
                <li
                  key={receipt.id}
                  className="flex flex-col gap-3 rounded-lg border border-border p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-medium">
                        {receipt.code} · {formatMoney(receipt.amount)}
                      </p>
                      <Badge variant={isRefund ? "warning" : "brand"}>
                        {receiptKindLabel(receipt.receipt_kind)}
                      </Badge>
                    </div>
                    <p className="text-muted">
                      {formatAppDate(receipt.issued_at)} · {receipt.concept} ·{" "}
                      {PAYMENT_METHOD_LABELS[receipt.payment_method]}
                    </p>
                    <p className="text-muted">
                      Saldo tras movimiento:{" "}
                      {formatMoney(receipt.balance_remaining)}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <a
                      href={receiptPdfHref(receipt.id, receipt.updated_at)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-9 items-center rounded-lg border border-border px-3 text-sm font-medium hover:bg-surface-muted"
                    >
                      Ver PDF
                    </a>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => handleWhatsApp(receipt.id)}
                    >
                      WhatsApp
                    </Button>
                    {canCreate || canVoid ? (
                      <a
                        href={`/dashboard/recibos/${receipt.id}/edit`}
                        className="inline-flex h-9 items-center rounded-lg border border-border px-3 text-sm font-medium hover:bg-surface-muted"
                      >
                        Corregir
                      </a>
                    ) : null}
                    {canVoid ? (
                      <Button
                        type="button"
                        variant="danger"
                        disabled={voidingId === receipt.id}
                        onClick={() => void handleVoid(receipt)}
                      >
                        {voidingId === receipt.id ? "Anulando…" : "Anular"}
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {canCreate ? (
          <div className="space-y-4 border-t border-border pt-4">
            <form action={handleCreatePayment} className="space-y-4">
              <h3 className="text-sm font-semibold">Registrar abono</h3>
              <div className="grid gap-4 sm:grid-cols-2">
                <Input
                  name="amount"
                  label="Monto *"
                  type="number"
                  step="0.01"
                  min="0.01"
                  required
                />
                <Select
                  name="paymentMethod"
                  label="Método *"
                  options={PAYMENT_OPTIONS}
                  defaultValue="CASH"
                  required
                />
                <div className="sm:col-span-2">
                  <Input
                    name="concept"
                    label="Concepto *"
                    defaultValue="Abono"
                    required
                  />
                </div>
                <div className="sm:col-span-2">
                  <Textarea name="notes" label="Notas" rows={2} />
                </div>
              </div>
              <SubmitButton>Registrar abono</SubmitButton>
            </form>

            {!showRefundForm ? (
              <Button
                type="button"
                variant="secondary"
                onClick={() => setShowRefundForm(true)}
                disabled={(amountPaid ?? 0) <= 0}
              >
                Registrar devolución
              </Button>
            ) : (
              <form action={handleCreateRefund} className="space-y-4 rounded-lg border border-amber-200 bg-amber-50/50 p-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-amber-900">
                    Registrar devolución
                  </h3>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => setShowRefundForm(false)}
                  >
                    Cancelar
                  </Button>
                </div>
                {amountPaid !== undefined && amountPaid > 0 ? (
                  <p className="text-sm text-amber-800">
                    Máximo devolvable: {formatMoney(amountPaid)} (según abonos
                    del contrato).
                  </p>
                ) : null}
                <div className="grid gap-4 sm:grid-cols-2">
                  <Input
                    name="amount"
                    label="Monto a devolver *"
                    type="number"
                    step="0.01"
                    min="0.01"
                    max={amountPaid ?? undefined}
                    required
                  />
                  <Select
                    name="paymentMethod"
                    label="Método *"
                    options={PAYMENT_OPTIONS}
                    defaultValue="CASH"
                    required
                  />
                  <div className="sm:col-span-2">
                    <Input
                      name="concept"
                      label="Concepto *"
                      defaultValue="Devolución — día menos / cortesía"
                      required
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <Textarea name="notes" label="Notas" rows={2} />
                  </div>
                </div>
                <SubmitButton variant="secondary">
                  Confirmar devolución
                </SubmitButton>
              </form>
            )}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
