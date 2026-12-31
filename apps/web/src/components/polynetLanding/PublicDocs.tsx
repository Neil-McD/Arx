import { memo, useLayoutEffect, useState } from "react";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import { ArrowUpRight, Copy, Search } from "lucide-react";
import {
  buildChunks,
  createDocSearch,
} from "../../../../../shared/productDocSections";
import {
  PRODUCT_DOCS,
  findProductDocBySlug,
  groupProductDocsBySection,
  type ProductDocEntry,
} from "../../docs/productDocsContent";
import { PublicFrame } from "./ConversionLanding";

const host = "https://www.polynet.ai";
const first = [
  "guides/connect-your-app",
  "guides/build-a-connected-member-app",
  "guides/connect-polynet-mcp",
  "guides/builder-quickstart",
];
const groups = [
  {
    section: "Start here",
    docs: first.flatMap((slug) => findProductDocBySlug(slug) ?? []),
  },
  ...groupProductDocsBySection().map((group) => ({
    ...group,
    docs: group.docs.filter((doc) => !first.includes(doc.slug)),
  })),
].filter((group) => group.docs.length);
const search = createDocSearch(PRODUCT_DOCS);

function guideLink(href: string, slug: string) {
  const url = new URL(href, host + "/docs/" + slug + ".md");
  if (url.origin !== host) return url.href;
  if (url.pathname.startsWith("/docs/") && !url.pathname.endsWith(".md"))
    return url.pathname + url.search + url.hash;
  const target = url.pathname.match(/^\/docs\/(.+)\.md$/)?.[1];
  return target && findProductDocBySlug(target)
    ? "/docs/" + target + url.hash
    : url.href;
}

const Reader = memo(function Reader({ doc }: { doc: ProductDocEntry }) {
  const sections = buildChunks(doc.slug, doc.content).filter(
    (chunk) => chunk.heading,
  );
  // Apply the same duplicate-heading suffixes as the public search index.
  function anchors() {
    return (tree: {
      children: Array<{
        tagName?: string;
        properties?: Record<string, unknown>;
        children?: unknown[];
      }>;
    }) => {
      let i = 0;
      for (const child of tree.children) {
        if (child.properties && /^h[1-6]$/.test(child.tagName ?? "")) {
          const section = sections[i++];
          if (!section) continue;
          child.properties.id = section.id.split("#")[1];
          child.children?.push({
            type: "element",
            tagName: "a",
            properties: {
              href: "/docs/" + section.id,
              ariaLabel: "Link to " + section.heading,
            },
            children: [{ type: "text", value: "#" }],
          });
        }
      }
    };
  }
  return (
    <div className="reader47">
      <Markdown
        remarkPlugins={[gfm]}
        rehypePlugins={[anchors]}
        components={{
          a: ({ href, children, "aria-label": label }) => (
            <a
              className={label ? "section-link" : undefined}
              aria-label={label}
              href={href ? guideLink(href, doc.slug) : undefined}
            >
              {children}
            </a>
          ),
        }}
      >
        {doc.content}
      </Markdown>
    </div>
  );
});

function Guide({ doc }: { doc: ProductDocEntry }) {
  const [heading, setHeading] = useState("");
  const [status, setStatus] = useState<"ready" | "copied" | "manual">("ready");
  useLayoutEffect(() => {
    const sections = buildChunks(doc.slug, doc.content);
    function focusSection() {
      const id = window.location.hash.slice(1);
      const section = sections.find(
        (chunk) => chunk.id === doc.slug + "#" + id,
      );
      setHeading(section?.heading ?? "");
      setStatus("ready");
      if (section)
        document
          .getElementById(id)
          ?.scrollIntoView({ block: "start", behavior: "instant" });
    }
    focusSection();
    window.addEventListener("hashchange", focusSection);
    return () => window.removeEventListener("hashchange", focusSection);
  }, [doc]);
  const path = "/docs/" + doc.slug + ".md";
  const prompt = `Read the public Polynet guide “${doc.title}”${heading ? " at “" + heading + "”" : ""} at ${host}${path}. With Polynet MCP, start with polynet_list at /, follow /docs/ and use polynet_read on ${path}, following next_offset until complete. Summarize the relevant steps and link to the source. Ask which community and outcome I want before proposing changes. Do not change access, billing or production settings.`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt);
      setStatus("copied");
    } catch {
      setStatus("manual");
    }
  }
  return (
    <article>
      <div className="toolbar47">
        <a className="back48" href="/developers">
          ← Developers
        </a>
        <button type="button" onClick={copy} aria-live="polite">
          <Copy size={15} />
          {status === "copied"
            ? "Copied"
            : status === "manual"
              ? "Select below"
              : "Copy for agent"}
        </button>
        <a href={path} target="_blank" rel="noopener">
          Markdown <ArrowUpRight size={14} />
        </a>
        <a className="llms48" href="/llms.txt" target="_blank" rel="noopener">
          llms.txt <ArrowUpRight size={14} />
        </a>
      </div>
      {status === "manual" && (
        <textarea
          aria-label="Agent prompt"
          readOnly
          value={prompt}
          onFocus={(e) => e.target.select()}
        />
      )}
      <Reader doc={doc} />
    </article>
  );
}

export default function PublicDocs({
  slug,
  onJoin,
}: {
  slug: string | null;
  onJoin: () => void;
}) {
  const doc = findProductDocBySlug(slug ?? first[0]);
  const [query, setQuery] = useState("");
  const hits = query.trim() ? search(query).results : null;
  useLayoutEffect(() => {
    document.title = (doc?.title ?? "Guide not found") + " · Polynet Docs";
  }, [doc]);
  return (
    <PublicFrame onJoin={onJoin}>
      <div className="docs47">
        <aside>
          <h2>Documentation</h2>
          <label>
            <Search size={15} />
            <input
              type="search"
              aria-label="Search documentation"
              placeholder={`Search ${PRODUCT_DOCS.length} guides & references`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          {hits ? (
            <nav aria-label="Search results" aria-live="polite">
              {!hits.length && <p>No matches. Try “checkout” or “roles”.</p>}
              {hits.map((hit) => (
                <a
                  key={hit.chunk_id}
                  href={"/docs/" + hit.chunk_id}
                  onClick={() => setQuery("")}
                >
                  {hit.heading}
                  <small>{hit.title}</small>
                </a>
              ))}
            </nav>
          ) : (
            <nav aria-label="Documentation">
              {groups.map((group) => (
                <div key={group.section}>
                  <h3>{group.section}</h3>
                  {group.docs.map((item) => (
                    <a
                      key={item.slug}
                      href={"/docs/" + item.slug}
                      aria-current={
                        item.slug === doc?.slug ? "page" : undefined
                      }
                    >
                      {item.title}
                    </a>
                  ))}
                </div>
              ))}
            </nav>
          )}
        </aside>
        {doc ? (
          <Guide key={doc.slug} doc={doc} />
        ) : (
          <article className="reader47">
            <h1>Guide not found</h1>
            <a href="/docs">Browse documentation</a>
          </article>
        )}
      </div>
    </PublicFrame>
  );
}
