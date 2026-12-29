import { describe, expect, it } from "vitest";
import { calculateApplicationFeeRefundAllocation } from "./communityApplicationFeeRefundCore";

describe("application fee refund allocation", () => {
  it("returns the full fee for one full refund", () => {
    expect(calculateApplicationFeeRefundAllocation({
      chargeAmountBaseUnits: 10_000,
      applicationFeeAmountBaseUnits: 290,
      targetRefundId: "re_full",
      refunds: [{ id: "re_full", amount: 10_000, created: 1, status: "succeeded" }],
    })).toBe(290);
  });

  it("allocates cumulative rounding deterministically across partial refunds", () => {
    const refunds = [
      { id: "re_one", amount: 3_333, created: 1, status: "succeeded" },
      { id: "re_two", amount: 3_333, created: 2, status: "succeeded" },
      { id: "re_three", amount: 3_334, created: 3, status: "succeeded" },
    ];
    const allocations = refunds.map((refund) =>
      calculateApplicationFeeRefundAllocation({
        chargeAmountBaseUnits: 10_000,
        applicationFeeAmountBaseUnits: 290,
        targetRefundId: refund.id,
        refunds,
      }),
    );
    expect(allocations).toEqual([96, 97, 97]);
    expect(allocations.reduce((sum, amount) => sum + amount, 0)).toBe(290);
  });

  it("ignores pending, failed, and canceled refunds", () => {
    const refunds = [
      { id: "re_pending", amount: 5_000, created: 1, status: "pending" },
      { id: "re_failed", amount: 5_000, created: 2, status: "failed" },
      { id: "re_canceled", amount: 5_000, created: 3, status: "canceled" },
    ];
    for (const refund of refunds) {
      expect(calculateApplicationFeeRefundAllocation({
        chargeAmountBaseUnits: 10_000,
        applicationFeeAmountBaseUnits: 290,
        targetRefundId: refund.id,
        refunds,
      })).toBe(0);
    }
  });

  it("uses created time and refund id as a stable order", () => {
    const refunds = [
      { id: "re_b", amount: 5_000, created: 1, status: "succeeded" },
      { id: "re_a", amount: 5_000, created: 1, status: "succeeded" },
    ];
    expect(calculateApplicationFeeRefundAllocation({
      chargeAmountBaseUnits: 10_000,
      applicationFeeAmountBaseUnits: 3,
      targetRefundId: "re_a",
      refunds,
    })).toBe(1);
    expect(calculateApplicationFeeRefundAllocation({
      chargeAmountBaseUnits: 10_000,
      applicationFeeAmountBaseUnits: 3,
      targetRefundId: "re_b",
      refunds,
    })).toBe(2);
  });

  it("preserves committed cents for every arrival order, including tiny and same-second refunds", () => {
    const rows = [1, 701, 48, 750].map((amount, i) => ({
      id: "re_" + i, status: "succeeded", created: 1, amount,
    }));
    function deliver(refunds: typeof rows, claimed: Map<string, number>) {
      const input = { chargeAmountBaseUnits: 1500, applicationFeeAmountBaseUnits: 43, refunds, claimed };
      for (const row of refunds) {
        const cents = calculateApplicationFeeRefundAllocation({ ...input, targetRefundId: row.id });
        if (claimed.has(row.id)) expect(cents).toBe(claimed.get(row.id));
        if (cents > 0) claimed.set(row.id, cents);
      }
      const total = refunds.reduce((sum, row) => sum + row.amount, 0);
      expect([...claimed.values()].reduce((a, b) => a + b, 0)).toBe(Math.floor(43 * total / 1500));
      for (const next of rows) {
        if (!refunds.includes(next)) deliver([...refunds, next], new Map(claimed));
      }
    }
    deliver([], new Map());
  });
});
