// @vitest-environment node
import { expect, test } from "vitest";
import type Stripe from "stripe";
import { requireTestKey, selectSeller } from "./provider";

test("the opt-in Stripe exercise refuses live, malformed and unrelated keys", () => {
  for (const key of ["", "sk_live_example", "pk_test_example", "rk_test_example", " sk_test_example", "sk_test_x\nother"]) {
    expect(() => requireTestKey(key)).toThrow("sandbox key");
  }
  expect(() => requireTestKey("sk_test_example")).not.toThrow();
});

test("require one eligible test seller and a complete result set", () => {
  const eligible = {
    type: "express", country: "US", charges_enabled: true, payouts_enabled: true,
    capabilities: { card_payments: "active" }, metadata: { user_id: "example" },
  } as unknown as Stripe.Account;
  const pick = (...data: Stripe.Account[]) => selectSeller({ data, has_more: false });
  for (const change of [
    { country: "KW" }, { charges_enabled: false }, { payouts_enabled: false }, { metadata: {} },
    { capabilities: { card_payments: "pending" } }, { type: "standard" }, { tos_acceptance: { service_agreement: "recipient" } },
  ]) {
    const other = { ...eligible, ...change } as Stripe.Account;
    expect(() => pick(other)).toThrow();
    expect(pick(eligible, other)).toBe(eligible);
  }
  expect(() => pick()).toThrow();
  expect(() => pick(eligible, eligible)).toThrow();
  expect(() => selectSeller({ data: [eligible], has_more: true })).toThrow();
});
