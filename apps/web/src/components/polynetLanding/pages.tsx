import { PublicFrame } from "./ConversionLanding";
import {
  ArrowUpRight,
  ArrowRight,
  Download,
  Database,
  LockKeyhole,
  CreditCard,
  GitBranch,
  Laptop,
  Network,
  Terminal,
  Blocks,
} from "lucide-react";
import { useEffect } from "react";
import type { LucideIcon } from "lucide-react";
import { trackStart } from "./ConversionLanding";
const repo = "https://github.com/Neil-McD/Arx";
const guides = repo + "/blob/main/docs/product/guides/";
type Page = "developers" | "ownership" | "lab";

const pages: Record<
  Page,
  {
    label: string;
    title: string;
    accent: string;
    intro: string;
    rows: [LucideIcon, string, string, string?, string?][];
  }
> = {
  ownership: {
    label: "Ownership & security",
    title: "Your community.",
    accent: "Your rules.",
    intro:
      "You choose who gets in, which answers become shared knowledge and how members pay. Polynet hosts your community records in the cloud.",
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
      [
        Download,
        "What you can take with you",
        "Download a member list as a CSV from Members. It includes names, handles, roles, plans, standing, join dates, last activity and what people are working on. It leaves out email addresses, lessons, conversations and community memory.",
      ],
      [
        GitBranch,
        "Code and hosting",
        "The platform source is available under AGPL-3.0. Hosted accounts, memberships, conversations and memory live in the cloud. Local AI and portable hosting are experiments in Polynet Lab.",
        "/lab",
        "Explore Polynet Lab",
      ],
    ],
  },
  developers: {
    label: "Developers",
    title: "Your app, your checkout.",
    accent: "Polynet underneath.",
    intro: "Keep your interface and sign-in. Use Polynet for community access, conversations and courses.",
    rows: [
      [
        Blocks,
        "Build a member app",
        "Use the MIT-licensed member SDK to add community features to your app. Start with an existing community and connect your sign-in from your server.",
        guides + "build-a-connected-member-app.md",
        "Member app guide",
      ],
      [
        CreditCard,
        "Connect your checkout",
        "In Settings → Your app, copy the setup prompt. Report subscriptions that include community access, including renewals and cancellations. Polynet charges 0% on these sales.",
        guides + "connect-your-app.md",
        "Checkout guide",
      ],
      [
        Terminal,
        "Connect an AI assistant",
        "Sign in to Polynet, connect your AI app over MCP and choose a community. Every request is checked against your role.",
        "/ai",
        "Setup instructions",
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
    return () => {
      document.title = prior;
    };
  }, [data]);
  return (
    <PublicFrame onJoin={onJoin}>
      <article className="detail45">
        <header>
          <span>{data.label}</span>
          <h1>
            {data.title}
            <br />
            <em>{data.accent}</em>
          </h1>
          <p>{data.intro}</p>
        </header>
        {data.rows.map(([Icon, title, copy, url, link]) => (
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
                  {url.startsWith("/#") || url === "/ownership" || url === "/lab" ? (
                    <ArrowRight size={15} />
                  ) : (
                    <ArrowUpRight size={15} />
                  )}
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
