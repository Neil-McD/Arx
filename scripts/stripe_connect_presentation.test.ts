import { expect, test } from "vitest";
import { buildStripeConnectPresentation } from "../apps/web/src/controllers/buildStripeConnectPresentation";

const status = (stripeConnect: Record<string, unknown>) => ({
  platform_fee_bps: 290,
  stripe_connect: {
    status: "ready", country: "US", service_agreement: "full", can_receive_community_revenue: true,
    requirements_currently_due: [], ...stripeConnect,
  },
}) as any;

test("an owner whose Stripe account is payouts-only is told, in plain words, that members can't pay yet", () => {
  const presentation = buildStripeConnectPresentation({
    accountCommerceStatus: status({ country: "KW", service_agreement: "recipient", can_receive_community_revenue: false }),
    surface: "community",
  });
  expect(presentation.isReady).toBe(false);
  expect(presentation.statusTitle).toBe("Members can't pay to join yet");
  expect(presentation.statusMessage).toMatch(/payouts only, not card payments/);
  expect(presentation.statusMessage).toMatch(/Contact Polynet support/);
  expect(presentation.statusMessage).toMatch(/eligible Stripe account that supports direct charges/);
});

test("a fully set-up account is ready for paid joining", () => {
  const presentation = buildStripeConnectPresentation({ accountCommerceStatus: status({}), surface: "community" });
  expect(presentation.isReady).toBe(true);
  expect(presentation.statusTitle).toBe("Ready for paid community subscriptions");
});

test("a linked existing Standard Stripe account and a deauthorized account show accurate status messages", () => {
  const standard = buildStripeConnectPresentation({
    accountCommerceStatus: status({ account_type: "standard" }),
    surface: "community",
  });
  expect(standard.isReady).toBe(true);
  expect(standard.statusMessage).toMatch(/Your connected Stripe account handles payment processing/);

  const deauthorized = buildStripeConnectPresentation({
    accountCommerceStatus: status({
      status: "restricted",
      can_receive_community_revenue: false,
      requirements_disabled_reason: "application_deauthorized",
    }),
    surface: "community",
  });
  expect(deauthorized.isReady).toBe(false);
  expect(deauthorized.statusMessage).toMatch(/disconnected from Polynet/i);
});

test("Express eligibility is clear before creation, while existing accounts retain their own status", () => {
  const fresh = { status: "not_connected", account_id: null, country: null, service_agreement: null, can_receive_community_revenue: false };
  const view = (selectedCountry: string, account: Record<string, unknown>) => buildStripeConnectPresentation({
    surface: "community", selectedCountry, accountCommerceStatus: status(account),
  });
  expect(view("KW", fresh).newAccountWarning).toContain("Kuwait");
  expect(view("KW", fresh).newAccountWarning).toContain("cannot take membership payments");
  expect(view("US", fresh).newAccountWarning).toBeNull();
  const pending = { ...fresh, account_id: "acct_test", account_type: "express", country: "KW",
    status: "pending_requirements", service_agreement: "recipient" };
  expect(view("KW", pending).newAccountWarning).toBeNull();
  expect(view("KW", pending).statusMessage).toContain("payouts only");
  expect(view("KW", { ...pending, service_agreement: "full", country: "US" }).newAccountWarning).toContain("Kuwait");
  expect(view("KW", { account_id: "acct_existing", account_type: "standard" })).toMatchObject({ isReady: true, newAccountWarning: null });
});
