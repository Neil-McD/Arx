import { Bridge, Ownership } from "./bridge";
import { PublicFrame, trackStart } from "./ConversionLanding";
import {
  ArrowUpRight,
  ArrowRight,
  Database,
  LockKeyhole,
  CreditCard,
  GitBranch,
  Laptop,
  Network,
  Terminal,
  Blocks,
  MessageCircle,
  Activity,
} from "lucide-react";
import { useEffect } from "react";
import type { LucideIcon } from "lucide-react";

const repo = "https://github.com/Neil-McD/Arx";
type Page = "developers" | "ownership" | "lab";

const pages: Record<
  Page,
  {
    label: string;
    title: string;
    accent: string;
    intro: string;
    rows: [LucideIcon, string, string, string?, string?, string?, string?][];
  }
> = {
  ownership: {
    label: "Ownership & security",
    title: "What you control.",
    accent: "What we host.",
    intro:
      "Keep your sign-in, your checkout and your relationship with customers. Polynet hosts your community records in the cloud.",
    rows: [
      [
        Database,
        "Community memory",
        "Follow an answer back to the original conversation. Correct a note in the Community Brain and see how the Guide’s next answer changes.",
        "/#brain",
        "Try editing a note",
      ],
      [
        LockKeyhole,
        "Access and AI",
        "Publishing a community makes it discoverable. You still decide who can join. A connected AI acts with your permissions in the community you select. Review a course draft before it goes live.",
        "/#agent",
        "Try a publishing approval",
      ],
      [
        CreditCard,
        "Membership income",
        "Connect your Stripe account to receive payouts. Polynet charges 2.9% on its checkout and 0% on membership subscriptions you sync from your own checkout. Payment processing fees still apply.",
        "/#memberships",
        "Compare payouts",
      ],
    ],
  },
  developers: {
    label: "Developers",
    title: "Build a programmable",
    accent: "community.",
    intro:
      "Sell memberships on your site. Spend less time in chat as your AI learns from discussions, answers questions and follows up.",
    rows: [
      [
        Blocks,
        "Build on your domain",
        "Use the browser SDK to show live plans and bring courses and conversations into your product. Members sign in with Polynet and return to your site.",
        "/docs/guides/build-a-connected-member-app",
        "Build a member app",
      ],
      [
        MessageCircle,
        "Answer a question once",
        "Add the Guide to your app. It uses shared notes from past conversations to answer the next member who asks. Update a note and the next answer changes.",
        "/#brain",
        "Try editing a note",
        "/docs/guides/build-a-connected-member-app#characters-and-guide-conversations",
        "Guide SDK",
      ],
      [
        Activity,
        "Know who needs a hand",
        "Send milestones from your product to the Members board. Your Chief of Staff can flag members who stall and draft a personal check-in for you.",
        "/#chief-of-staff",
        "Try a follow-up",
        "/docs/guides/connect-your-app#member-milestones",
        "Milestones API",
      ],
      [
        CreditCard,
        "Choose your checkout",
        "Choose Stripe Connect, your own Stripe checkout or Whop in Settings → Plans → Add plan. To connect your product, copy the setup prompt in Settings → Your app.",
        "/docs/guides/connect-your-app#choose-one-checkout-for-your-community",
        "Checkout guide",
      ],
      [
        Terminal,
        "Work with your own AI",
        "Connect your AI assistant through MCP. Ask it to draft a lesson from a discussion, then review the lesson before publishing. Your community permissions apply.",
        "/ai",
        "Connect your agent",
        "/docs/guides/connect-polynet-mcp",
        "MCP guide",
      ],
      [
        GitBranch,
        "Read the source",
        "Inspect the platform implementation and AGPL-3.0 license on GitHub.",
        repo,
        "Open repository",
      ],
    ],
  },
  lab: {
    label: "Polynet Lab · Pre-alpha",
    title: "Local AI.",
    accent: "Shared on your terms.",
    intro: "Two experiments in progress. Hosted Polynet currently stores community records in the cloud.",
    rows: [
      [
        Laptop,
        "Private drafts",
        "We’re testing AI that runs on your computer. Write offline, review an excerpt and choose what to share with a community.",
      ],
      [
        Network,
        "Portable communities",
        "We’re exploring how a community could move between hosts while keeping its history and membership intact.",
        "/ownership",
        "What you control today",
      ],
    ],
  },
};

export function Detail({ page, onJoin }: { page: Page; onJoin: () => void }) {
  const data = pages[page];
  useEffect(() => {
    const prior = document.title;
    document.title = data.label + " · Polynet";
    if (window.location.hash) {
      const target = document.getElementById(window.location.hash.slice(1));
      target?.scrollIntoView({ block: "start" });
    }
    return () => {
      document.title = prior;
    };
  }, [data]);
  return (
    <PublicFrame onJoin={onJoin}>
      <article className={"detail45 page47 " + page}>
        <header>
          <span>{data.label}</span>
          <h1>
            {data.title}
            <br />
            <em>{data.accent}</em>
          </h1>
          <p>{data.intro}</p>
          {page === "developers" && (
            <div className="start47">
              <a className="cta" href="/docs">
                Read the docs <ArrowRight size={16} />
              </a>
              <a href="/ai">
                Connect your agent <ArrowRight size={15} />
              </a>
            </div>
          )}
        </header>
        {page === "developers" && <Bridge />}
        {page === "ownership" && <Ownership />}
        {data.rows.map(([Icon, title, copy, url, link, extra, text]) => (
          <section key={title}>
            <h2>
              <Icon size={22} strokeWidth={1.5} />
              {title}
            </h2>
            <div>
              <p>{copy}</p>
              {url && (
                <a href={url} target={url.startsWith("https") ? "_blank" : undefined} rel="noopener">
                  {link}{" "}
                  {url.startsWith("/") ? <ArrowRight size={15} /> : <ArrowUpRight size={15} />}
                </a>
              )}
              {extra && (
                <a className="extra48" href={extra}>
                  {text} <ArrowRight size={15} />
                </a>
              )}
            </div>
          </section>
        ))}
        <div className="end46">
          <button className="cta" onClick={trackStart(page, onJoin)}>
            Start a community
          </button>
          <a href="/pricing">
            Compare plans <ArrowRight size={15} />
          </a>
        </div>
      </article>
    </PublicFrame>
  );
}
