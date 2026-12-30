import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

type ProductDocAudience = "builder" | "member" | "llm" | "operator";

type ProductDocSearchMetadataInput = {
  aliases?: string[];
  keywords?: string[];
  queries?: string[];
  relatedSlugs?: string[];
  boost?: number;
};

type ProductDocSearchMetadata = {
  aliases: string[];
  keywords: string[];
  queries: string[];
  related_slugs: string[];
  boost: number;
};

type ProductDocManifestEntry = {
  id: string;
  slug: string;
  title: string;
  section: string;
  summary: string;
  audience: ProductDocAudience[];
  status: string;
  source: string;
  search?: ProductDocSearchMetadataInput;
};

type ProductDocsManifest = {
  version: number;
  defaultSlug: string;
  docs: ProductDocManifestEntry[];
};

type ParsedFrontmatter = Record<string, string | string[] | null>;

type ProductDocChunk = {
  id: string;
  slug: string;
  heading: string | null;
  level: number | null;
  text: string;
  word_count: number;
  search_text: string;
};

type ProductDocIndexEntry = ProductDocManifestEntry & {
  search: ProductDocSearchMetadata;
  frontmatter: ParsedFrontmatter;
  content: string;
  headings: string[];
  keywords: string[];
  chunks: ProductDocChunk[];
  word_count: number;
  search_text: string;
};

type ProductDocsIndex = {
  version: 1;
  source_manifest: string;
  manifest_hash: string;
  source_hash: string;
  default_slug: string;
  docs: ProductDocIndexEntry[];
};

export type ProductDocsArtifacts = {
  index: ProductDocsIndex;
  indexJson: string;
  llmsTxt: string;
  llmsFullTxt: string;
  catalogTs: string;
};

const repoRoot = process.cwd();
const manifestRelativePath = "docs/product/manifest.json";
const generatedIndexRelativePath = "docs/product/generated/index.json";
const llmsRelativePath = "docs/product/llms.txt";
const publicLlmsRelativePath = "apps/web/public/llms.txt";
const llmsFullRelativePath = "docs/product/llms-full.txt";
const catalogTsRelativePath = "shared/productDocsCatalog.generated.ts";
const CANONICAL_WEB_ORIGIN = "https://www.polynet.ai";
const PRODUCT_DOC_SUBDIRS = ["primitives", "guides", "reference"] as const;

function repoPath(relativePath: string): string {
  return path.join(repoRoot, relativePath);
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function readText(relativePath: string): string {
  return readFileSync(repoPath(relativePath), "utf8");
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, "\n");
}

function parseFrontmatter(raw: string): {
  frontmatter: ParsedFrontmatter;
  content: string;
  hasFrontmatter: boolean;
} {
  const normalized = normalizeNewlines(raw);
  const match = normalized.match(/^---\n([\s\S]*?)\n---\s*/);
  if (!match) {
    return {
      frontmatter: {},
      content: normalized.trim(),
      hasFrontmatter: false,
    };
  }

  const frontmatter: ParsedFrontmatter = {};
  for (const line of match[1].split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separatorIndex = trimmed.indexOf(":");
    if (separatorIndex === -1) continue;
    const key = trimmed.slice(0, separatorIndex).trim();
    const rawValue = trimmed.slice(separatorIndex + 1).trim();
    if (!rawValue || rawValue === "null") {
      frontmatter[key] = null;
      continue;
    }
    if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
      frontmatter[key] = rawValue
        .slice(1, -1)
        .split(",")
        .map((item) => item.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
      continue;
    }
    if (rawValue.includes(",") && key === "audience") {
      frontmatter[key] = rawValue
        .split(",")
        .map((item) => item.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
      continue;
    }
    frontmatter[key] = rawValue.replace(/^["']|["']$/g, "");
  }

  return {
    frontmatter,
    content: normalized.slice(match[0].length).trim(),
    hasFrontmatter: true,
  };
}

function wordCount(value: string): number {
  const words = value.match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g);
  return words?.length ?? 0;
}

function normalizeSearchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/`{1,3}/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function slugify(value: string): string {
  const normalized = normalizeSearchText(value).replace(/\s+/g, "-");
  return normalized || "section";
}

function extractHeadings(content: string): Array<{ level: number; title: string; lineIndex: number }> {
  const headings: Array<{ level: number; title: string; lineIndex: number }> = [];
  const lines = content.split("\n");
  lines.forEach((line, lineIndex) => {
    const match = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!match) return;
    headings.push({
      level: match[1].length,
      title: match[2].replace(/\s+#+$/, "").trim(),
      lineIndex,
    });
  });
  return headings;
}

function buildChunks(slug: string, content: string): ProductDocChunk[] {
  const lines = content.split("\n");
  const chunks: ProductDocChunk[] = [];
  const seenIds = new Map<string, number>();
  let activeHeading: { level: number; title: string } | null = null;
  let activeLines: string[] = [];

  function pushActive() {
    const text = activeLines.join("\n").trim();
    if (!text) return;
    const baseId = `${slug}#${activeHeading ? slugify(activeHeading.title) : "overview"}`;
    const seenCount = seenIds.get(baseId) ?? 0;
    seenIds.set(baseId, seenCount + 1);
    const id = seenCount === 0 ? baseId : `${baseId}-${seenCount + 1}`;
    chunks.push({
      id,
      slug,
      heading: activeHeading?.title ?? null,
      level: activeHeading?.level ?? null,
      text,
      word_count: wordCount(text),
      search_text: normalizeSearchText([activeHeading?.title, text].filter(Boolean).join(" ")),
    });
  }

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (headingMatch) {
      pushActive();
      activeHeading = {
        level: headingMatch[1].length,
        title: headingMatch[2].replace(/\s+#+$/, "").trim(),
      };
      activeLines = [line];
      continue;
    }
    activeLines.push(line);
  }
  pushActive();

  if (chunks.length > 0) return chunks;

  const text = content.trim();
  return [
    {
      id: `${slug}#overview`,
      slug,
      heading: null,
      level: null,
      text,
      word_count: wordCount(text),
      search_text: normalizeSearchText(text),
    },
  ];
}

function keywordTokens(values: string[]): string[] {
  const keywords = new Set<string>();
  for (const value of values) {
    for (const token of normalizeSearchText(value).split(" ")) {
      if (token.length < 3) continue;
      keywords.add(token);
    }
  }
  return Array.from(keywords).sort();
}

function normalizeMetadataStringList(raw: unknown, maxItems: number): string[] {
  if (!Array.isArray(raw)) return [];
  const values: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const value = String(item ?? "").replace(/\s+/g, " ").trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(value);
    if (values.length >= maxItems) break;
  }
  return values;
}

function normalizeSearchMetadata(raw: ProductDocSearchMetadataInput | undefined): ProductDocSearchMetadata {
  const boostRaw = Number(raw?.boost ?? 1);
  const boost = Number.isFinite(boostRaw)
    ? Math.max(0.5, Math.min(boostRaw, 3))
    : 1;
  return {
    aliases: normalizeMetadataStringList(raw?.aliases, 16),
    keywords: normalizeMetadataStringList(raw?.keywords, 32),
    queries: normalizeMetadataStringList(raw?.queries, 16),
    related_slugs: normalizeMetadataStringList(raw?.relatedSlugs, 16),
    boost,
  };
}

function assertAllProductMarkdownIndexed(manifest: ProductDocsManifest): void {
  const indexedSources = new Set(manifest.docs.map((doc) => doc.source.replace(/\\/g, "/")));
  const unindexed: string[] = [];
  for (const subdir of PRODUCT_DOC_SUBDIRS) {
    const dirAbs = repoPath(path.join("docs/product", subdir));
    if (!existsSync(dirAbs)) continue;
    for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const rel = `docs/product/${subdir}/${entry.name}`;
      if (!indexedSources.has(rel)) {
        unindexed.push(rel);
      }
    }
  }
  if (unindexed.length > 0) {
    throw new Error(
      `Unindexed product doc(s) missing from ${manifestRelativePath}: ${unindexed.sort().join(", ")}`,
    );
  }
}

function buildIndex(manifest: ProductDocsManifest, manifestRaw: string): ProductDocsIndex {
  assertAllProductMarkdownIndexed(manifest);
  const docs: ProductDocIndexEntry[] = manifest.docs.map((doc) => {
    if (!existsSync(repoPath(doc.source))) {
      throw new Error(`Missing product doc source: ${doc.source}`);
    }
    const raw = readText(doc.source);
    const parsed = parseFrontmatter(raw);
    if (!parsed.hasFrontmatter) {
      throw new Error(`Missing frontmatter in product doc source: ${doc.source}`);
    }
    const search = normalizeSearchMetadata(doc.search);
    const headings = extractHeadings(parsed.content).map((heading) => heading.title);
    const chunks = buildChunks(doc.slug, parsed.content);
    const keywords = keywordTokens([
      doc.id,
      doc.slug,
      doc.title,
      doc.section,
      doc.summary,
      doc.status,
      ...doc.audience,
      ...search.aliases,
      ...search.keywords,
      ...search.queries,
      ...search.related_slugs,
      ...headings,
    ]);
    const searchText = normalizeSearchText([
      doc.slug,
      doc.title,
      doc.section,
      doc.summary,
      doc.status,
      ...doc.audience,
      ...search.aliases,
      ...search.keywords,
      ...search.queries,
      ...search.related_slugs,
      ...keywords,
      ...headings,
      parsed.content,
    ].join(" "));

    return {
      ...doc,
      search,
      frontmatter: parsed.frontmatter,
      content: parsed.content,
      headings,
      keywords,
      chunks,
      word_count: wordCount(parsed.content),
      search_text: searchText,
    };
  });

  const sourceHashInput = docs
    .map((doc) => `${doc.source}\0${doc.content}\0${JSON.stringify(doc.frontmatter)}\0${JSON.stringify(doc.search)}`)
    .join("\0");

  return {
    version: 1,
    source_manifest: manifestRelativePath,
    manifest_hash: sha256(manifestRaw),
    source_hash: sha256(sourceHashInput),
    default_slug: manifest.defaultSlug,
    docs,
  };
}

function buildLlmsTxt(index: ProductDocsIndex): string {
  const lines = [
    "# Polynet",
    "",
    "> Polynet is where communities live, each with its own AI guide. Hosts run channels, courses, events, pods and paid memberships; the guide answers members from the community's own courses and conversations, keeps what the community learns, and helps the host keep members moving. People can connect their own AI (Claude, ChatGPT, Codex, Cursor and others) to the communities they belong to, and builders can power custom worlds or connect their own SaaS apps on top of the same backend.",
    "",
    "## Connect your AI (Official MCP)",
    "",
    `- Official remote MCP server: ${CANONICAL_WEB_ORIGIN}/runtime/mcp (streamable HTTP).`,
    `- OAuth 2.1 discovery: ${CANONICAL_WEB_ORIGIN}/.well-known/oauth-protected-resource (RFC 9728). Never ask a person for a password or token.`,
    "- Each person acts with exactly their own role in each community (member, moderator or builder); the server re-checks every request.",
    "- Start with `polynet_list` at `/`, and follow only the paths it returns.",
    `- Setup steps for each AI tool: ${CANONICAL_WEB_ORIGIN}/ai`,
    "",
    "## Build a landing page or connect your app",
    "",
    `- **Build a landing page on your domain, browser world or custom frontend** (static site, Three.js, Vite, React, Next.js — zero backend secrets, OAuth PKCE, \`@polynet/app-sdk/browser\`): [${CANONICAL_WEB_ORIGIN}/docs/guides/build-a-connected-member-app.md](${CANONICAL_WEB_ORIGIN}/docs/guides/build-a-connected-member-app.md)`,
    "- Read `/communities/<slug>/builder/plans.json` with polynet_read. Use the selected checkout provider. Only checkout.plans lists public native offers. Use the exact checkout_url for a plain link or app.join for a signed-in return.",
    `- **Connect an existing SaaS or paid product** (One Door: keep your own sign-in & checkout, report sales with \`POST /apps/v1/sales\`, verify Polynet purchases with \`GET /apps/v1/access?source=polynet\`, receive Standard Webhooks): [${CANONICAL_WEB_ORIGIN}/docs/guides/connect-your-app.md](${CANONICAL_WEB_ORIGIN}/docs/guides/connect-your-app.md)`,
    `- **Connect your coding agent via MCP**: [${CANONICAL_WEB_ORIGIN}/docs/guides/connect-polynet-mcp.md](${CANONICAL_WEB_ORIGIN}/docs/guides/connect-polynet-mcp.md)`,
    `- **Full docs in one Markdown file**: [${CANONICAL_WEB_ORIGIN}/llms-full.txt](${CANONICAL_WEB_ORIGIN}/llms-full.txt)`,
    "",
    "## Using Polynet through an AI",
    "",
    "- Read a community's rules (`/communities/<slug>/rules.md`) before writing anything there.",
    "- Posts and replies go out as the person, marked as made through an AI.",
    "- Some host actions (roles, removals, publishing) wait for the person's own Yes inside Polynet.",
    "- Joining and paying happen in Polynet, not through an AI.",
    "",
    "## Documentation",
    "",
    `Fetch any page directly as raw Markdown at \`${CANONICAL_WEB_ORIGIN}/docs/<slug>.md\` or send \`Accept: text/markdown\` to \`${CANONICAL_WEB_ORIGIN}/docs/<slug>\`.`,
    "",
  ];

  for (const doc of index.docs) {
    lines.push(
      `- [${doc.title}](${CANONICAL_WEB_ORIGIN}/docs/${doc.slug}.md) (${doc.section}): ${doc.summary}`,
    );
  }

  lines.push(
    "",
    "## Pages",
    "",
    `- [Home](${CANONICAL_WEB_ORIGIN}/): what Polynet is`,
    `- [Use your own AI](${CANONICAL_WEB_ORIGIN}/ai): connect Claude, ChatGPT, Codex, Cursor and others`,
    `- [Pricing](${CANONICAL_WEB_ORIGIN}/pricing): free to build; paid plans add the AI guide`,
    `- [Communities](${CANONICAL_WEB_ORIGIN}/discover): communities open to join`,
    `- [The Polynet community](${CANONICAL_WEB_ORIGIN}/c/polynet): see a live community`,
    `- [Terms](${CANONICAL_WEB_ORIGIN}/terms) and [Privacy](${CANONICAL_WEB_ORIGIN}/privacy)`,
    "- Support: support@polynet.ai",
    "",
  );

  return `${lines.join("\n").trim()}\n`;
}

function buildLlmsFullTxt(index: ProductDocsIndex): string {
  const lines = [
    "# Polynet Product Docs Full Context",
    "",
    "This file is generated from `docs/product/manifest.json` and the Markdown sources it lists.",
    "Do not edit this file directly. Edit source Markdown, then run `npm run generate:product-docs-index`.",
    "",
    "## Directory",
    "",
  ];

  for (const doc of index.docs) {
    lines.push(`- \`${doc.slug}\` — ${doc.title}: ${doc.summary}`);
  }

  lines.push("", "## Documents", "");

  for (const doc of index.docs) {
    lines.push(
      `# ${doc.title}`,
      "",
      `Slug: \`${doc.slug}\``,
      `Source: \`${doc.source}\``,
      `Section: ${doc.section}`,
      `Audience: ${doc.audience.join(", ")}`,
      `Status: ${doc.status}`,
      `Summary: ${doc.summary}`,
      "",
      doc.content,
      "",
    );
  }

  return `${lines.join("\n").trim()}\n`;
}

function buildCatalogTs(index: ProductDocsIndex): string {
  const entries = index.docs.map((doc) => ({
    slug: doc.slug,
    title: doc.title,
    section: doc.section,
    summary: doc.summary,
    content: doc.content,
  }));
  return [
    "// Generated by `npm run generate:product-docs-index` from `docs/product/manifest.json`.",
    "// Do not edit directly.",
    "",
    "export type ProductDocCatalogEntry = {",
    "  slug: string;",
    "  title: string;",
    "  section: string;",
    "  summary: string;",
    "  content: string;",
    "};",
    "",
    `export const PRODUCT_DOCS_CATALOG: ReadonlyArray<ProductDocCatalogEntry> = ${JSON.stringify(entries, null, 2)};`,
    "",
  ].join("\n");
}

export function buildProductDocsArtifacts(): ProductDocsArtifacts {
  const manifestRaw = readText(manifestRelativePath);
  const manifest = JSON.parse(manifestRaw) as ProductDocsManifest;
  const index = buildIndex(manifest, manifestRaw);
  return {
    index,
    indexJson: `${JSON.stringify(index, null, 2)}\n`,
    llmsTxt: buildLlmsTxt(index),
    llmsFullTxt: buildLlmsFullTxt(index),
    catalogTs: buildCatalogTs(index),
  };
}

export function writeProductDocsArtifacts(): void {
  const artifacts = buildProductDocsArtifacts();
  mkdirSync(repoPath("docs/product/generated"), { recursive: true });
  writeFileSync(repoPath(generatedIndexRelativePath), artifacts.indexJson);
  writeFileSync(repoPath(llmsRelativePath), artifacts.llmsTxt);
  writeFileSync(repoPath(publicLlmsRelativePath), artifacts.llmsTxt);
  writeFileSync(repoPath(llmsFullRelativePath), artifacts.llmsFullTxt);
  writeFileSync(repoPath(catalogTsRelativePath), artifacts.catalogTs);
  console.log(`Wrote ${generatedIndexRelativePath}`);
  console.log(`Wrote ${llmsRelativePath}`);
  console.log(`Wrote ${publicLlmsRelativePath}`);
  console.log(`Wrote ${llmsFullRelativePath}`);
  console.log(`Wrote ${catalogTsRelativePath}`);
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  writeProductDocsArtifacts();
}
