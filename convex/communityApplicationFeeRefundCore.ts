export type StripeRefundAllocationInput = {
  id: string;
  amount: number;
  created: number;
  status: string | null;
};

function normalizedBaseUnits(value: unknown): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.max(0, Math.floor(amount)) : 0;
}

function refundIsSucceeded(status: string | null): boolean {
  return String(status ?? "").trim().toLowerCase() === "succeeded";
}

export function calculateApplicationFeeRefundAllocation(args: {
  chargeAmountBaseUnits: number;
  applicationFeeAmountBaseUnits: number;
  targetRefundId: string;
  refunds: StripeRefundAllocationInput[];
  claimed?: ReadonlyMap<string, number>;
}): number {
  const chargeAmount = normalizedBaseUnits(args.chargeAmountBaseUnits);
  const applicationFeeAmount = normalizedBaseUnits(args.applicationFeeAmountBaseUnits);
  const targetRefundId = String(args.targetRefundId ?? "").trim();
  if (chargeAmount <= 0 || applicationFeeAmount <= 0 || !targetRefundId) return 0;

  const succeeded = args.refunds
    .map((refund) => ({
      id: String(refund.id ?? "").trim(),
      amount: normalizedBaseUnits(refund.amount),
      created: normalizedBaseUnits(refund.created),
      status: refund.status,
    }))
    .filter((refund) => refund.id && refund.amount > 0 && refundIsSucceeded(refund.status))
    .sort((left, right) => left.created - right.created || left.id.localeCompare(right.id));

  // Stripe timestamps have second precision. A later refund can sort before
  // one already credited. Keep every claim fixed, including an interrupted
  // provider request, and distribute only the remaining cumulative amount.
  const claimed = args.claimed;
  let refundedBefore = 0;
  let allocated = 0;
  for (const refund of succeeded) {
    if (!claimed?.has(refund.id)) continue;
    if (refund.id === targetRefundId) return normalizedBaseUnits(claimed.get(refund.id));
    refundedBefore += refund.amount;
    allocated += normalizedBaseUnits(claimed.get(refund.id));
  }
  for (const refund of succeeded) {
    if (claimed?.has(refund.id)) continue;
    const refundedAfter = Math.min(chargeAmount, refundedBefore + refund.amount);
    const feeAfter = Math.floor((applicationFeeAmount * refundedAfter) / chargeAmount);
    if (refund.id === targetRefundId) return Math.max(0, feeAfter - allocated);
    allocated = Math.max(allocated, feeAfter);
    refundedBefore = refundedAfter;
  }
  return 0;
}
