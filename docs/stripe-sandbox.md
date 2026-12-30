# Stripe Connect sandbox

Run this before putting a paid founder in front of a new checkout or billing change. The exercise uses the Polynet test platform and a test Express seller. It never needs a live card or a production identity.

## What runs where

| Component | Evidence |
|---|---|
| Stripe | Hosted Checkout and invoice pages, real test-mode payments, test clock, Connect events, fee and balance entries |
| Hosted staging | Read-only configuration check, then a matching signed Connect receipt for each event the test consumed |
| Current backend | Actual Polynet actions, queries and HTTP webhook route running with local Convex test records and synthetic identities |
| Excluded | Live account approval, production email and authentication, hosted membership creation, bank settlement and payout |

Staging may mark the events ignored because the member, checkout and community exist only in memory. A hosted receipt proves delivery and signature verification. It cannot confirm an entitlement. Stripe CLI signs the forwarded copy separately. The test verifies that signature and passes the original body and signature to Polynet. Both chat and connected-app access must agree.

## Run

Use the repository root with dependencies installed, a Convex login that can read the Polynet development deployment and Stripe CLI on PATH. The exercise was verified with Stripe CLI 1.57.0. It reads only the staging Stripe key from Convex, verifies test mode and requires one eligible US Express seller. Never paste a key into the command, change the seller or point it at production. A missing or ambiguous setup stops the run.

```sh
npm run check:stripe-sandbox -- -t preflight
npm run check:stripe-sandbox
```

The first command checks access, both event destinations and the listener without creating payments. The second includes that check and four purchase scenarios. For one case, use the same filter with `renewal`, `guest-refund`, `member-refund` or `seller-stop`. The ordinary test suite only runs offline tests. Keep the operator terminal private.

1. Open each fresh loopback link in the same machine's browser. Use a private browser window without a wallet. Confirm **Sandbox**, **Polynet sandbox proof** and **USD 29.50 monthly** at Checkout. Confirm **Sandbox**, the matching test email and **USD 29.50** on the invoice. Stop on any mismatch.
2. Use only the printed synthetic email if asked. Select Card, Stripe's [test Visa](https://docs.stripe.com/testing#cards) ending in 4242, a future expiry, test CVC, US ZIP and the name Polynet Sandbox. Turn off saving details. Complete within six minutes of each prompt. Never use Link, a saved card or a real payment method.
3. For renewal, pay once at Checkout. Wait for the test clock to simulate a decline. Open the new invoice link from personal Billing and pay the original invoice once. The test checks the same seller, customer, invoice and subscription. It advances the test clock for the scheduled cancellation. The access checks sample local time around the 48-hour grace boundary.
4. For `guest-refund` and `member-refund`, complete Checkout once per case and let the program issue the refunds. One buyer has no grant. The other claims the membership and then requests a stop through personal Billing.
5. The `seller-stop` case runs automatically with Stripe's test payment method. It starts with an existing in-memory membership backed by a new USD 29.50 test subscription. It verifies a full refund and fee reversal, loss of chat and app access, and a separate stop requested by the connected seller. Both billing views must show Stripe confirmation. The program closes its subscription, archives the test product and removes the temporary customer.
6. Verify all five checks pass. Keep only the totals and redacted results. The program expires open sessions, deletes its test clock and cancels any remaining subscription tied to its own refund checkout. Stripe retains its test transaction history. If the process was killed, use the exact run email or `polynet_sandbox_run` identifier in Stripe test mode, confirm that no renewal remains and remove only that run's clock. Never delete other sandbox records.

## Launch decision

- A redirect or a duplicate notice cannot create additional access or payment. A failed renewal retains the last paid period. Recovery uses the original invoice.
- A settled half refund keeps access and reverses the proportionate fee. A full refund closes access. The seller may still bear processing costs. On a USD 29.50 test charge the fee was USD 0.86, with two USD 0.43 credits on the split refund. Reconcile the actual balance entries for each seller.
- A fully refunded guest without a grant cannot use personal Billing. The webhook must stop that subscription and leave the checkout blocked on retry. A member with an existing grant has a separate stop control. For a full exit, explicitly verify the member's stop with Stripe. A refund by itself does not prove a member canceled.
- Hold paid expansion if amounts, identities, access or future billing disagree. Never infer a bank payout from a balance entry. Reconcile the first authorized live sale, the seller's payout and the bank receipt separately.
