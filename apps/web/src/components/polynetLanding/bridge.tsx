import { useState } from "react";
import { ArrowRight, Check, ArrowLeft, PanelsTopLeft, UsersRound } from "lucide-react";

const ways: Array<[string, typeof ArrowRight, string, string, string, string]> = [
  [
    "Product first",
    ArrowRight,
    "Include your community.",
    "Choose which product subscriptions include community access.",
    "Report subscriptions",
    "/docs/guides/connect-your-app#1-report-your-own-sales",
  ],
  [
    "Shared access",
    Check,
    "One purchase unlocks both.",
    "Sell through one checkout. If you switch, existing subscribers keep access.",
    "Set up shared access",
    "/docs/guides/connect-your-app#honor-existing-purchases-of-a-shared-bundle",
  ],
  [
    "Community first",
    ArrowLeft,
    "Include your product.",
    "Your app checks each paid membership and unlocks the features it includes.",
    "Verify paid access",
    "/docs/guides/connect-your-app#verify-a-paid-membership",
  ],
];

let lastSelection = 1;

export function Bridge() {
  const [i, pick] = useState(lastSelection);
  const [label, Icon, title, body, action, href] = ways[i];
  return (
    <div className="bridge47" id="access" data-way={i}>
      <div className="picker47" role="group" aria-label="Choose what a purchase unlocks">
        {ways.map(([l, I], j) => (
          <button
            key={l}
            type="button"
            aria-pressed={j === i}
            onClick={() => {
              lastSelection = j;
              pick(j);
            }}
          >
            <I size={16} />
            {l}
          </button>
        ))}
      </div>
      <div className="vista47" aria-hidden="true">
        <svg viewBox="0 0 900 220" preserveAspectRatio="none">
          <defs>
            <linearGradient id="hues">
              <stop stopColor="#b29aff" />
              <stop offset=".5" stopColor="#ffddcf" />
              <stop offset="1" stopColor="#ff9eb2" />
            </linearGradient>
          </defs>
          {Array.from({ length: 105 }, (_, j) => (
            <circle
              key={j}
              cx={(j * 253.67) % 898}
              cy={10 + Math.sin(j * 3.28) ** 2 * 182}
              r={j % 13 === 0 ? 1.1 : 0.6}
              fill="#f0deff"
              opacity={0.16 + (j % 7) * 0.08}
            />
          ))}
          {Array.from({ length: 31 }, (_, j) => {
            const y = 30 + j * 5,
              z = 120 * Math.sin((j / 30) * Math.PI);
            return (
              <path
                key={j}
                d={`M-2 ${y} C100 ${y - z}, 172 ${105 + z * 0.36},225 105 S350 ${y + z * 0.5} 450 105 S570 ${200 - y - z * 0.5} 675 105 S790 ${y + z} 902 ${y}`}
                fill="none"
                stroke="url(#hues)"
                strokeWidth=".8"
                opacity={0.18 + (0.23 * Math.abs(15 - j)) / 15}
              />
            );
          })}
          <g key={label} className="signal48" strokeLinecap="round" strokeWidth="2" fill="none">
            {i !== 0 && (
              <path d={i === 1 ? "M450 105H225" : "M675 105H225"} pathLength={1} stroke="#d0bcff" />
            )}
            {i !== 2 && (
              <path d={i === 1 ? "M450 105H675" : "M225 105H675"} pathLength={1} stroke="#ffd1b7" />
            )}
          </g>
        </svg>
        <div className="endpoint">
          <b>
            <PanelsTopLeft />
          </b>
          <span>Your product</span>
        </div>
        <div className="crossing">
          <Icon />
        </div>
        <div className="endpoint">
          <b>
            <UsersRound />
          </b>
          <span>Your community</span>
        </div>
      </div>
      <div aria-live="polite" className="caption47">
        <h2>{title}</h2>
        <p>{body}</p>
        <a href={href}>
          {action} <ArrowRight size={15} />
        </a>
      </div>
    </div>
  );
}

export function Fees() {
  return (
    <div className="fees47">
      <div>
        <h2>Where do members pay?</h2>
        <p>Polynet’s fee on a $100 membership, before processing</p>
      </div>
      <div>
        <b>$0</b>
        <span>0% on your checkout</span>
        <p>Report qualifying memberships from your app or sync Stripe or Whop.</p>
      </div>
      <div>
        <b>$2.90</b>
        <span>2.9% on Polynet checkout</span>
        <p>Sell from your community page. Payouts go to your connected Stripe account.</p>
      </div>
      <footer>
        Processing fees apply either way. Choosing an external provider for the community closes new
        Polynet paid joins and plan changes. Existing subscriptions continue.{" "}
        <a href="/developers#access">See how shared access works →</a>
      </footer>
    </div>
  );
}

export function Ownership() {
  const [i, set] = useState(0);
  const choices: Array<[string, string, string, string, string]> = [
    [
      "Your decisions",
      "Who gets access",
      "Set a joining policy, choose paid plans and decide which product features each plan unlocks. A public listing can still require approval or payment.",
      "/developers#access",
      "Explore shared access",
    ],
    [
      "Hosted data",
      "Where records live",
      "Polynet hosts accounts, memberships, conversations and shared memory in the cloud. You can run your own product and checkout alongside it. Local AI and portable hosting are experiments in Polynet Lab.",
      "/lab",
      "See what’s in the Lab",
    ],
    [
      "Exports",
      "What you can take with you",
      "Export a member CSV with names, handles, roles, plans, standing, join dates, last activity and current projects. It excludes email addresses, posts, lessons and community memory.",
      "/docs/reference/security-privacy",
      "Read about data and privacy",
    ],
  ];
  const [, title, copy, url, link] = choices[i];
  return (
    <div className="owner47">
      <div className="picker47" role="group" aria-label="What ownership covers">
        {choices.map(([l], j) => (
          <button key={l} type="button" aria-pressed={i === j} onClick={() => set(j)}>
            {l}
          </button>
        ))}
      </div>
      <div className="caption47" aria-live="polite">
        <h2>{title}</h2>
        <p>{copy}</p>
        <a href={url}>
          {link} <ArrowRight size={15} />
        </a>
      </div>
    </div>
  );
}
