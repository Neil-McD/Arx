import { StableFramedMedia } from "../../../../../shared/StableFramedMedia";
import { BANNER } from "./RealAppPreview";
import { useState } from "react";
import { Lock, Check, RotateCcw } from "lucide-react";
function Card({ title, note, children }: React.PropsWithChildren<{ title: React.ReactNode; note: string }>) {
  return (
    <div className="cl-card">
      <div className="cl-card-title">{title}</div>
      <p className="cl-card-note">{note}</p>
      {children}
    </div>
  );
}

const exact = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const amount = (cents: number) => exact.format(cents / 100);

function JoinPreview({ price, external }: { price: number; external: boolean }) {
  const [joined, setJoined] = useState(false);
  return (
    <div className="example">
      <div className="cl-page">
        <div className="address">
          <Lock size={12} aria-hidden="true" />
          {external ? "buildclub.example/checkout" : "polynet.ai/c/the-build-club"}
        </div>
        <StableFramedMedia className="club-banner" imageUrl={BANNER} alt="" aria-hidden={true} />
        <div className="join-body">
          <div className="join-state" role="status">
            {joined ? (
              <Card
                title={
                  <>
                    <Check size={18} />
                    You’re in
                  </>
                }
                note={
                  external
                    ? "Your app confirmed the membership. The Build Club is now unlocked in Polynet."
                    : "Payment confirmed. You now have access to The Build Club."
                }
              >
                <button className="cl-primary" onClick={() => setJoined(false)}>
                  <RotateCcw size={15} />
                  Try again
                </button>
                <p className="cl-fine">Sample membership. No charge was made.</p>
              </Card>
            ) : (
              <Card
                title={external ? "The Build Club" : "Join The Build Club"}
                note={
                  external
                    ? "Monthly membership · Includes community access"
                    : "Four lessons, a private discussion group and Friday workshops."
                }
              >
                <div className="cl-price">
                  ${price}
                  <span>/month</span>
                </div>
                <button type="button" className="cl-primary" onClick={() => setJoined(true)}>
                  {external ? "Subscribe for $" + price : "Join community"}
                </button>
                <p className="cl-fine">
                  {external ? "Billed by The Build Club" : "You pay with Stripe. Cancel anytime."}
                </p>
              </Card>
            )}
          </div>
        </div>
      </div>
      <p className="sample-label">{external ? "Your app" : "Polynet"} demo · No payment taken</p>
    </div>
  );
}

export function Memberships({ feeBps }: { feeBps: number }) {
  const [external, setExternal] = useState(false);
  const [members, setMembers] = useState(120);
  const [price, setPrice] = useState(49);
  // Round each fee per charge in cents. These are sample US card rates.
  const cents = 100 * price,
    gross = members * cents;
  const processing = members * (Math.round((cents * 290) / 10000) + 30);
  const fee = external ? 0 : members * Math.round((cents * feeBps) / 10000);
  const net = gross - fee - processing;
  const [whole, fraction] = amount(net).split(".");
  return (
    <section className="money43" id="memberships" aria-labelledby="membership-title">
      <div className="money-copy">
        <h2 id="membership-title">
          Share a link.
          <br />
          Get paid.
        </h2>
        <p>
          {external
            ? "Keep checkout on your site. Connect your app to sync membership purchases, renewals and cancellations with Polynet."
            : "Set your monthly price and share your join page. Payments go to your connected Stripe account."}
        </p>
        <p>{external ? "Pay 0% to Polynet on memberships you sync." : "Paid memberships are included on Free."}</p>
      </div>
      <div className="estimate">
        <h3>Estimated monthly payout</h3>
        <div className="switch45" role="group" aria-label="Checkout">
          <button type="button" aria-pressed={!external} onClick={() => setExternal(false)}>
            Polynet · {feeBps / 100}%
          </button>
          <button type="button" aria-pressed={external} onClick={() => setExternal(true)}>
            Your checkout · 0%
          </button>
        </div>
        <label htmlFor="member-count">
          Paying members<output htmlFor="member-count">{members.toLocaleString("en-US")}</output>
        </label>
        <input
          type="range"
          id="member-count"
          min="10"
          max="1000"
          step="10"
          value={members}
          style={{ "--amount": (100 * (members - 10)) / (1000 - 10) + "%" } as React.CSSProperties}
          onChange={(e) => setMembers(+e.target.value)}
        />
        <div className="prices" role="group" aria-label="Monthly price per member">
          {[29, 49, 99].map((v) => (
            <button type="button" key={v} aria-pressed={price === v} onClick={() => setPrice(v)}>
              ${v}
            </button>
          ))}
          <span>per month</span>
        </div>
        <output className="payout" aria-label="Estimated monthly payout after fees" aria-live="polite">
          {whole}
          <small>.{fraction}</small>
        </output>
        <p className="net-label">a month after estimated fees</p>
        <div className="split" aria-hidden="true">
          {[net, processing, fee].map((value, i) => (
            <i key={i} style={{ flexGrow: value }} />
          ))}
        </div>
        <dl>
          <div>
            <dt>Members pay</dt>
            <dd>{amount(gross)}</dd>
          </div>
          <div>
            <dt>Stripe, 2.9% + 30¢</dt>
            <dd>−{amount(processing)}</dd>
          </div>
          <div>
            <dt>Polynet, {external ? 0 : feeBps / 100}%</dt>
            <dd>
              {fee ? "−" : ""}
              {amount(fee)}
            </dd>
          </div>
        </dl>
        <p className="rates">
          US card estimate. Processing fees vary.{" "}
          {external ? (
            <>
              Your app reports subscriptions that include community access.{" "}
              <a href="/developers">How it works&nbsp;→</a>
            </>
          ) : (
            "Any paid Polynet plan is separate."
          )}
        </p>
      </div>
      <JoinPreview key={price + String(external)} price={price} external={external} />
    </section>
  );
}
