import { Header } from "./navigation";
import { Hero, Closing } from "./frame";
import { Story } from "./story";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { RealAppPreview } from "./RealAppPreview";
import { formatAiCredits } from "../../../../../shared/agentRoiSummary";
import {
  POLYNET_COMMUNITY_PLATFORM_FEE_BPS,
  POLYNET_FOUNDER_TIER_CATALOG,
  type FounderPlanTier,
} from "../../../../../shared/founderPlan";
import {
  CALL_ROOM_CHIEF_MONTHLY_PARTICIPANT_MINUTES,
  CALL_ROOM_GUIDE_MONTHLY_PARTICIPANT_MINUTES,
} from "../../../../../shared/polynetCallRoom";
import { rememberLandingPlanChoice } from "../../../../../shared/landingPlanChoice";

import "./ConversionLanding.css";
import "./marketing.css";
import { captureProductAnalyticsEvent } from "../../posthogAnalytics";
import { buildPolynetMcpSetupForOrigin } from "../../../../../shared/polynetMcpSetup";
import { Copy } from "lucide-react";
import { HarnessStack } from "./HarnessStack";

type JoinProps = { onJoin: () => void };

// The prices and included AI credits come from the same numbers checkout charges.
const dollars = (baseUnits: number) => `$${baseUnits / 100}`;
const GUIDE = POLYNET_FOUNDER_TIER_CATALOG.guide;
const CHIEF = POLYNET_FOUNDER_TIER_CATALOG.chief_of_staff;
export const LANDING_OFFER_LINE = `Free to build · Guide ${dollars(GUIDE.monthlyPriceBaseUnits)}/mo · Chief of Staff ${dollars(CHIEF.monthlyPriceBaseUnits)}/mo`;
export const FEE = `${POLYNET_COMMUNITY_PLATFORM_FEE_BPS / 100}%`;

type Plan = {
  tier: FounderPlanTier | null;
  name: string;
  line: string;
  price: string;
  per: string;
  points: string[];
  ai: string | null;
  note?: string;
  button: string;
  lit?: boolean;
};
export const LANDING_PLANS: Plan[] = [
  {
    tier: null,
    name: "Free",
    line: "Run your whole community",
    price: "$0",
    per: "/ month",
    ai: null,
    button: "Start free",
    points: [
      "Unlimited members",
      "Channels, courses and events",
      "Paid memberships via Stripe",
      "Track member progress",
      "Connect your own AI",
    ],
  },
  {
    tier: "guide",
    name: GUIDE.label,
    line: "Give each member a private Guide",
    price: dollars(GUIDE.monthlyPriceBaseUnits),
    per: "/ month per community",
    button: `Start with ${GUIDE.label}`,
    ai: `${formatAiCredits(GUIDE.includedCostMicros, { unit: false })} AI credits and ${CALL_ROOM_GUIDE_MONTHLY_PARTICIPANT_MINUTES.toLocaleString("en-US")} call minutes included each month`,
    points: [
      "Everything in Free",
      "Private Guide and @mentions",
      "Shared notes in the Community Brain",
      "Live calls, replays and chat",
    ],
  },
  {
    tier: "chief_of_staff",
    name: CHIEF.label,
    line: "Follow up before members drift away",
    price: dollars(CHIEF.monthlyPriceBaseUnits),
    per: "/ month per community",
    lit: true,
    button: `Start with ${CHIEF.label}`,
    ai: `${formatAiCredits(CHIEF.includedCostMicros, { unit: false })} AI credits and ${CALL_ROOM_CHIEF_MONTHLY_PARTICIPANT_MINUTES.toLocaleString("en-US")} call minutes included each month, with optional boosts under your cap`,
    points: [
      "Everything in Guide",
      "Morning brief and member check-ins",
      "Draft replies to unanswered questions",
      "Call recaps and decisions",
    ],
  },
];

export const INCLUDED: Array<[string, string]> = [
  ["Channels and messages", "Group channels, threaded replies, direct messages and a calm inbox."],
  ["Courses and knowledge", "Publish lessons, see who's progressing, attach notes and files."],
  [
    "Members board",
    "Track every member from day one to real results, with checkpoints that tick themselves and optional Auto-move.",
  ],
  [
    "Events and pods",
    "One-off or recurring sessions with reminders, plus private rooms and calls for cohorts and small groups.",
  ],
  ["Paid memberships", "Charge for access, with payouts straight to you through Stripe."],
  ["Works with your own AI", "Connect Claude or ChatGPT. It acts inside your permissions."],
];

export const QUESTIONS: Array<[string, string]> = [
  [
    "Is the Free plan really free?",
    "Yes. Unlimited members, courses, channels, pods, events and the Members board, with no time limit. You pay only if you turn on Guide or Chief of Staff, or when you sell memberships.",
  ],
  [
    "Do I still need Zoom or a call-recording tool?",
    "No. On Guide, you can host built-in video calls for events and pods (up to 25 people) and every replay and chat saves straight to Knowledge. On Chief of Staff, rooms scale to 100 people and Call Intelligence turns every call into transcripts, recaps, decisions, action items and lasting notes in your Community Brain. Any call can be flipped between Members and Private (hosts only) in one click.",
  ],
  [
    "How far do AI credits go?",
    "A typical member question or reply uses just a few credits. 3,000 credits on Guide covers hundreds of answers a month, and 20,000 credits on Chief of Staff covers daily briefs, Call Intelligence recaps, proactive member check-ins and active discussions for a growing community.",
  ],
  [
    "What happens at the monthly credit limit?",
    "The AI pauses until your next billing cycle. You never get a surprise bill. On Chief of Staff you can turn on optional $30 boosts (+20,000 credits), under a monthly cap you set.",
  ],
  [
    "How does charging members work?",
    `Connect Stripe once and set your community to free, approval-only or paid. Payouts go to your account, less a ${FEE} Polynet fee and Stripe’s processing fee. Using your own checkout? Connect your app and report subscriptions that include community access, including renewals and cancellations. Polynet charges 0% on those sales.`,
  ],
  [
    "Can I change plans later?",
    "Yes. Plans are month to month per community. Start free and move up or down whenever you like.",
  ],
];

// Funnel step: which door a visitor used, and from where on the page. A plan
// button also remembers the plan, so it is offered first once the community
// exists; every other door starts free.
export function trackStart(placement: string, onJoin: () => void, tier: FounderPlanTier | null = null) {
  return () => {
    captureProductAnalyticsEvent("start_community_clicked", { placement, ...(tier ? { plan_tier: tier } : {}) });
    rememberLandingPlanChoice(tier);
    onJoin();
  };
}

function trackFind(placement: string) {
  return () => captureProductAnalyticsEvent("find_community_clicked", { placement });
}

// Named in the Terms and on the server-rendered public pages (apps/web/publicPages.ts).
const OPERATOR_NAME = "EXECUTIVEINTELLIGENCE LLC";
const SUPPORT_EMAIL = "support@polynet.ai";

// "See it live": Polynet's own community, open to look around before signing up.
const LIVE_COMMUNITY_PATH = "/c/polynet";

// The Polynet mark on its graphite tile, as the tab icon draws it. Same
// geometry as scripts/generate_brand_icons.mjs.
const MARK_NODES: Record<string, [number, number, number]> = {
  a: [133, 148, 34],
  hub: [258, 205, 62],
  c: [382, 98, 34],
  d: [440, 268, 40],
  e: [304, 378, 34],
  f: [72, 295, 34],
};
const MARK_LINKS: Array<[string, string]> = [
  ["a", "hub"],
  ["a", "f"],
  ["f", "hub"],
  ["hub", "c"],
  ["c", "d"],
  ["hub", "d"],
  ["hub", "e"],
  ["e", "d"],
];
function Mark(props: { size: number }) {
  return (
    <svg className="mark" viewBox="12 -2 488 488" width={props.size} height={props.size} aria-hidden="true">
      <rect x="12" y="-2" width="488" height="488" rx="107" fill="#15161A" />
      <g transform="translate(256 242) scale(1.0157) translate(-259 -238)" fill="#B9A2FF" stroke="#B9A2FF">
        {MARK_LINKS.map(([from, to]) => (
          <line
            key={`${from}-${to}`}
            x1={MARK_NODES[from][0]}
            y1={MARK_NODES[from][1]}
            x2={MARK_NODES[to][0]}
            y2={MARK_NODES[to][1]}
            strokeWidth="26"
            strokeLinecap="round"
          />
        ))}
        {Object.entries(MARK_NODES).map(([id, [cx, cy, r]]) => (
          <circle key={id} cx={cx} cy={cy} r={r} stroke="none" />
        ))}
      </g>
    </svg>
  );
}

export function Brand() {
  return (
    <a className="brand" href="/" aria-label="Polynet home">
      <Mark size={28} />
      <span>Polynet</span>
    </a>
  );
}

// The top bar's Product menu: what Polynet is made of, each entry a place
// that exists today (a home page section or a public page).
const PRODUCT_MENU = [
  [
    ["Community home", "Channels, courses and events", "/#how"],
    ["Paid memberships", "Set a price and get paid", "/#memberships"],
    ["Members board", "Track each member’s progress", "/#members-board"],
  ],
  [
    ["Memory & Guide", "Answers from your community", "/#brain"],
    ["Chief of Staff", "See who needs a follow-up", "/#chief-of-staff"],
    ["Your own AI", "Connect Claude, ChatGPT and more", "/#agent"],
  ],
];
export function PublicFrame(props: { onJoin: () => void; children: ReactNode }) {
  return (
    <div className="pn-landing">
      <div className="page">
        <Header Brand={Brand} groups={PRODUCT_MENU} join={trackStart("header", props.onJoin)} />

        <main>{props.children}</main>

        <footer className="footer">
          <div className="footer-cols">
            <div className="footer-identity">
              <Brand />
              <span>Communities that think. Yours to own.</span>
            </div>
            <nav aria-label="Product">
              <b>Product</b>
              {PRODUCT_MENU.flat().map(([title, , href]) => (
                <a key={title} href={href}>
                  {title}
                </a>
              ))}
            </nav>
            <nav aria-label="Polynet">
              <b>Polynet</b>
              <a href="https://github.com/Neil-McD/Arx" target="_blank" rel="noopener">
                Open source
              </a>
              <a href="/pricing">Pricing</a>
              <a href="/discover" onClick={trackFind("footer")}>
                Communities
              </a>
              <a href={LIVE_COMMUNITY_PATH}>See it live</a>
              <a href="/login">Sign in</a>
            </nav>
            <nav aria-label="Resources">
              <b>Resources</b>
              <a href="/ownership">Ownership &amp; security</a>
              <a href="/developers">Developers</a>
              <a href="/lab">Polynet Lab</a>
              <a href="/ai">Use your own AI</a>

              <a href="/pricing#questions">Questions</a>
              <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
            </nav>
            <nav aria-label="Legal">
              <b>Legal</b>
              <a href="/terms">Terms</a>
              <a href="/privacy">Privacy</a>
            </nav>
          </div>
          <div className="footer-base">
            <span>© 2026 Polynet. Operated by {OPERATOR_NAME}.</span>
            <button type="button" onClick={trackStart("footer", props.onJoin)}>
              Start a community →
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

// The three plans. A plan button remembers the plan, so it is offered first
// once the community exists.
export function PlanCards(props: { onJoin: () => void; placement: string }) {
  return (
    <div className="cards three plans">
      {LANDING_PLANS.map((plan) => (
        <article className={plan.lit ? "card plan lit" : "card plan"} key={plan.name}>
          <header>
            <h3>
              {plan.name}
              {plan.lit ? <span className="recommended">Recommended</span> : null}
            </h3>
            <p>{plan.line}</p>
          </header>
          <p className="price">
            <strong>{plan.price}</strong> {plan.per}
          </p>
          <ul>
            {plan.points.map((point) => (
              <li key={point}>{point}</li>
            ))}
            {plan.ai ? <li className="ai">{plan.ai}</li> : null}
          </ul>
          {plan.note ? <p className="plan-note">{plan.note}</p> : null}
          <button
            className={plan.lit ? "cta" : "cta-secondary"}
            type="button"
            onClick={trackStart(
              `${props.placement}_${plan.name.toLowerCase().replace(/\s+/g, "_")}`,
              props.onJoin,
              plan.tier,
            )}
          >
            {plan.button}
          </button>
        </article>
      ))}
    </div>
  );
}

// Pricing, the questions and the six "included" items moved to /pricing;
// links people saved to their old places on the home page follow them there.
const MOVED_TO_PRICING: Record<string, string> = {
  "#pricing": "/pricing",
  "#pricing-title": "/pricing",
  "#questions": "/pricing#questions",
  "#questions-title": "/pricing#questions",
  "#included": "/pricing#included",
  "#included-title": "/pricing#included",
};
export function movedToPricing(hash: string): string | null {
  return MOVED_TO_PRICING[hash] ?? null;
}

// Sections fade in once as they come into view. Without the observer (or with
// motion turned down) everything is simply there.
// `late` changes when a section arrives after the first draw, so that
// section is watched too and never stays hidden.
function useReveal(late: unknown) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root || typeof IntersectionObserver === "undefined") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const seen = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.setAttribute("data-in", "1");
          seen.unobserve(entry.target);
        }
      },
      { threshold: 0.12 },
    );
    root.setAttribute("data-anim", "1");
    root.querySelectorAll("[data-rv]:not([data-in])").forEach((node) => seen.observe(node));
    return () => {
      seen.disconnect();
      root.removeAttribute("data-anim");
    };
  }, [late]);
  return ref;
}

// The hero's second button (Neil, Nov 27): set Polynet up from your own AI.
// It copies the official setup prompt (shared/polynetMcpSetup.ts) for this
// site's MCP address; pasted into Claude, ChatGPT, Codex, Cursor and the rest,
// it adds Polynet and walks you through signing in. Without a clipboard, it
// opens the page that explains the setup.
function CopySetupPrompt() {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    captureProductAnalyticsEvent("setup_prompt_copied", { placement: "hero" });
    try {
      await navigator.clipboard.writeText(buildPolynetMcpSetupForOrigin(window.location.origin).setupBundle);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2600);
    } catch {
      window.location.assign("/ai");
    }
  };
  return (
    <button
      type="button"
      className="cta-setup"
      onClick={() => {
        void copy();
      }}
      aria-live="polite"
    >
      <Copy size={14} aria-hidden="true" />
      {copied ? "Copied to clipboard" : "Copy AI setup prompt"}
    </button>
  );
}

export function ConversionLanding({ onJoin }: JoinProps) {
  const reveal = useReveal(null);

  useEffect(() => {
    const moved = movedToPricing(window.location.hash);
    if (moved) {
      window.location.replace(moved);
      return;
    }
    captureProductAnalyticsEvent("home_viewed");
    function followSection() {
      const section = document.getElementById(location.hash.slice(1));
      if (!section?.closest(".pn-landing")) return;
      if (section.id === "members-board") section.click();
      else section.scrollIntoView({ block: "start" });
    }
    const frame = requestAnimationFrame(followSection);
    window.addEventListener("hashchange", followSection);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", followSection);
    };
  }, []);

  return (
    <PublicFrame onJoin={onJoin}>
      <div ref={reveal} className="landing-body">
        <Hero join={trackStart("hero", onJoin)} setup={<CopySetupPrompt />} marks={<HarnessStack />}>
          <RealAppPreview />
        </Hero>

        <Story feeBps={POLYNET_COMMUNITY_PLATFORM_FEE_BPS} />
        <section className="plans-line" aria-labelledby="plans-line-title" data-rv>
          <div className="plans-line-head">
            <h2 id="plans-line-title">Start free. Upgrade as you grow.</h2>
            <p className="tier45">
              Connect your own AI on Free. Add Guide for private answers and built-in video calls, or Chief of Staff
              for daily briefs, follow-ups and call recaps.
            </p>
            <a
              className="more"
              href="/pricing"
              onClick={() => captureProductAnalyticsEvent("compare_plans_clicked", { placement: "home" })}
            >
              Compare plans →
            </a>
          </div>
          <PlanCards onJoin={onJoin} placement="home" />
          <p className="terms46">
            Cancel anytime. Polynet checkout costs {FEE} plus Stripe processing.{" "}
            <a href="/pricing#questions">Fees and plan limits →</a>
          </p>
        </section>

        <Closing join={trackStart("closing", onJoin)} />
      </div>
    </PublicFrame>
  );
}
