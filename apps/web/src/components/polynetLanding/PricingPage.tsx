import { Fragment, useEffect } from "react";

import { formatAiCredits } from "../../../../../shared/agentRoiSummary";
import { POLYNET_FOUNDER_TIER_CATALOG } from "../../../../../shared/founderPlan";
import {
  CALL_ROOM_CHIEF_MAX_PARTICIPANTS,
  CALL_ROOM_CHIEF_MONTHLY_PARTICIPANT_MINUTES,
  CALL_ROOM_GUIDE_MAX_PARTICIPANTS,
  CALL_ROOM_GUIDE_MONTHLY_PARTICIPANT_MINUTES,
} from "../../../../../shared/polynetCallRoom";
import "./ConversionLanding.css";
import { captureProductAnalyticsEvent } from "../../posthogAnalytics";
import { FEE, INCLUDED, LANDING_PLANS, PlanCards, PublicFrame, QUESTIONS, trackStart } from "./ConversionLanding";

const GUIDE = POLYNET_FOUNDER_TIER_CATALOG.guide;
const CHIEF = POLYNET_FOUNDER_TIER_CATALOG.chief_of_staff;

// A cell is a tick (true), a dash (false) or a few words.
type Cell = boolean | string;
type Row = { name: string; hint?: string; cells: [Cell, Cell, Cell] };
type Group = { title: string; rows: Row[] };

const ALL: [Cell, Cell, Cell] = [true, true, true];
const GUIDE_UP: [Cell, Cell, Cell] = [false, true, true];
const CHIEF_ONLY: [Cell, Cell, Cell] = [false, false, true];

// Only what each plan does today. The prices and AI credit amounts come from the
// same numbers checkout charges.
export const COMPARE: Group[] = [
  {
    title: "Your community",
    rows: [
      { name: "Members", cells: ["Unlimited", "Unlimited", "Unlimited"] },
      { name: "Channels, threads and direct messages", cells: ALL },
      { name: "Courses and knowledge", cells: ALL },
      { name: "Members board", hint: "Stages, auto-ticking checkpoints, wins and optional Auto-move.", cells: ALL },
      { name: "Events and recurring calls", hint: "Bring your own Zoom or Meet link on Free, or host built-in rooms on Guide and Chief of Staff.", cells: ALL },
      { name: "Pods for cohorts and small groups", cells: ALL },
      { name: "Weekly digest emails", cells: ALL },
      { name: "Connect your own Claude or ChatGPT", cells: ALL },
    ],
  },
  {
    title: "Calls & Call Intelligence",
    rows: [
      {
        name: "Built-in video calls (community and pods)",
        cells: [
          false,
          `Up to ${CALL_ROOM_GUIDE_MAX_PARTICIPANTS} people`,
          `Up to ${CALL_ROOM_CHIEF_MAX_PARTICIPANTS} people`,
        ],
      },
      {
        name: "Monthly call minutes included",
        cells: [
          false,
          `${CALL_ROOM_GUIDE_MONTHLY_PARTICIPANT_MINUTES.toLocaleString("en-US")} / mo`,
          `${CALL_ROOM_CHIEF_MONTHLY_PARTICIPANT_MINUTES.toLocaleString("en-US")} / mo`,
        ],
      },
      { name: "Automatic video replays and call chat saved to Knowledge", cells: GUIDE_UP },
      { name: "One-click Members or Private (hosts-only) call visibility", cells: GUIDE_UP },
      {
        name: "Call Intelligence: automatic transcripts, recaps, decisions and action items",
        cells: CHIEF_ONLY,
      },
      {
        name: "Calls automatically teach your Community Brain and draft a #general recap",
        cells: CHIEF_ONLY,
      },
    ],
  },
  {
    title: "Money",
    rows: [
      { name: "Paid memberships", cells: ALL },
      { name: "Payouts to your own Stripe account", cells: ALL },
      { name: "Polynet checkout", hint: "Stripe's processing fee is separate.", cells: [FEE, FEE, FEE] }, { name: "Your own checkout", hint: "On reported subscriptions that include community access. Processing fees still apply.", cells: ["0%", "0%", "0%"] },
    ],
  },
  {
    title: "The AI",
    rows: [
      { name: "A private guide for every member", cells: GUIDE_UP },
      { name: "Replies when tagged in channels", cells: GUIDE_UP },
      { name: "Follow-ups in active threads", cells: GUIDE_UP },
      { name: "Community brain", hint: "What your community learns, kept and connected.", cells: GUIDE_UP },
      { name: "Daily morning brief for you", cells: CHIEF_ONLY },
      { name: "Proactive welcomes & check-ins for quiet or stalled members", cells: CHIEF_ONLY },
      { name: "Reply drafts for unanswered questions", cells: CHIEF_ONLY },
      { name: "AI follow-ups & highlights on the Members board", cells: CHIEF_ONLY },
      { name: "Draft or automatic mode", hint: "You choose what waits for approval and what sends on its own.", cells: CHIEF_ONLY },
    ],
  },
  {
    title: "AI credits & billing",
    rows: [
      {
        name: "AI credits included each month",
        cells: [
          false,
          formatAiCredits(GUIDE.includedCostMicros, { unit: false }),
          formatAiCredits(CHIEF.includedCostMicros, { unit: false }),
        ],
      },
      { name: "Extra AI credits", cells: [false, "Upgrade to Chief of Staff", "Optional $30 boosts (+20,000 credits)"] },
      { name: "At the monthly limit", cells: [false, "Pauses until next month", "Pauses, or boost under a cap you set"] },
      { name: "Surprise bills", cells: ["Never", "Never", "Never"] },
      { name: "Billed", hint: "Each community has its own plan.", cells: ["Never", "Monthly", "Monthly"] },
    ],
  },
];

const PRICING_QUESTIONS: Array<[string, string]> = [
  ...QUESTIONS,
  ["Is a plan per community?", "Yes. Each community has its own plan, so one can run on Chief of Staff while another stays free."],
];

function CellView(props: { cell: Cell }) {
  if (props.cell === true) return <span className="tick" role="img" aria-label="Included">✓</span>;
  if (props.cell === false) return <span className="dash" role="img" aria-label="Not included">–</span>;
  return <>{props.cell}</>;
}

export function PricingPage(props: { onJoin: () => void }) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = "Pricing · Polynet";
    captureProductAnalyticsEvent("pricing_viewed");
    // Arriving at /pricing#questions (or #included, #compare) from another page.
    const target = window.location.hash ? document.getElementById(window.location.hash.slice(1)) : null;
    target?.scrollIntoView();
    return () => {
      document.title = previousTitle;
    };
  }, []);

  return (
    <PublicFrame onJoin={props.onJoin}>
      <div className="pricing-page">
        <section className="pricing-head" aria-labelledby="pricing-title">
          <span className="eyebrow46">Pricing</span><h1 id="pricing-title">Start free. <em>Upgrade as you grow.</em></h1>
          <p className="subhead">Unlimited members and your own AI on Free. Upgrade for a private Guide for every member or a Chief of Staff for your team.</p>
        </section>

        <section className="pricing-plans" aria-label="Plans">
          <PlanCards onJoin={props.onJoin} placement="pricing_page" />
          <p className="microcopy">Month to month, cancel anytime. Polynet checkout costs {FEE} plus Stripe processing. Pay 0% to Polynet on membership subscriptions reported from your own checkout.</p>
        </section>

        <section className="included" id="included" aria-labelledby="included-title">
          <h2 id="included-title">Every plan includes</h2>
          <div className="grid-six">
            {INCLUDED.map(([title, text]) => <article key={title}><h3>{title}</h3><p>{text}</p></article>)}
          </div>
        </section>

        <section className="compare" id="compare" aria-labelledby="compare-title">
          <h2 id="compare-title">Compare plans</h2>
          <div className="compare-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col"><span className="visually-hidden">Feature</span></th>
                  {LANDING_PLANS.map((plan) => (
                    <th scope="col" key={plan.name} className={plan.lit ? "lit" : undefined}>
                      <b>{plan.name}</b>
                      <span>{plan.price} / month</span>
                      <button className={plan.lit ? "cta cta-small" : "cta-secondary cta-small"} type="button"
                        onClick={trackStart(`pricing_table_${plan.name.toLowerCase().replace(/\s+/g, "_")}`, props.onJoin, plan.tier)}>
                        {plan.tier ? "Start" : "Start free"}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {COMPARE.map((group) => (
                  <Fragment key={group.title}>
                    <tr className="group"><th scope="rowgroup" colSpan={4}>{group.title}</th></tr>
                    {group.rows.map((row) => (
                      <tr key={row.name}>
                        <th scope="row">{row.name}{row.hint ? <small>{row.hint}</small> : null}</th>
                        {row.cells.map((cell, index) => (
                          <td key={index} className={LANDING_PLANS[index]?.lit ? "lit" : undefined}><CellView cell={cell} /></td>
                        ))}
                      </tr>
                    ))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="questions" id="questions" aria-labelledby="questions-title">
          <h2 id="questions-title">Questions</h2>
          <dl>
            {PRICING_QUESTIONS.map(([question, answer]) => <div key={question}><dt>{question}</dt><dd>{answer}</dd></div>)}
          </dl>
        </section>

        <section className="closing" aria-labelledby="closing-title">
          <h2 id="closing-title">Start free. Upgrade when it pays for itself.</h2>
          <button className="cta" type="button" onClick={trackStart("pricing_closing", props.onJoin)}>Start a community</button>
          <p className="microcopy">Questions about a plan? <a href="mailto:support@polynet.ai">support@polynet.ai</a></p>
        </section>
      </div>
    </PublicFrame>
  );
}
