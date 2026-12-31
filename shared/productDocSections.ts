type ProductDocChunk = {
  id: string;
  slug: string;
  heading: string | null;
  level: number | null;
  text: string;
  word_count: number;
  search_text: string;
};

export function wordCount(value: string): number {
  const words = value.match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g);
  return words?.length ?? 0;
}

export function normalizeSearchText(value: string): string {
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

export function buildChunks(slug: string, content: string): ProductDocChunk[] {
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
      search_text: normalizeSearchText(
        [activeHeading?.title, text].filter(Boolean).join(" "),
      ),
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

// The browser and MCP receive the same public manifest, without duplicate bodies.
type SearchableGuide = {
  slug: string;
  title: string;
  section: string;
  summary: string;
  content: string;
  search?: {
    aliases: string[];
    keywords: string[];
    queries: string[];
    boost: number;
  };
};

const stopWords = new Set(
  "a an and are can do does for from how i in is it my of on or the to what with you your".split(
    " ",
  ),
);

export function createDocSearch(guides: readonly SearchableGuide[]) {
  const index = guides.map((doc) => {
    const aliases = [
      ...(doc.search?.aliases ?? []),
      ...(doc.search?.queries ?? []),
    ].map(normalizeSearchText);
    const title = normalizeSearchText(doc.title);
    const keywords = [
      ...aliases,
      normalizeSearchText(doc.search?.keywords.join(" ") ?? ""),
    ].join(" ");
    const summary = normalizeSearchText(
      [doc.section, doc.summary, doc.slug].join(" "),
    );
    let cursor = 0;
    const chunks = buildChunks(doc.slug, doc.content).map((chunk) => {
      const offset = doc.content.indexOf(chunk.text, cursor);
      cursor = offset + chunk.text.length;
      return {
        ...chunk,
        offset,
        label: normalizeSearchText(chunk.heading ?? ""),
      };
    });
    return { doc, aliases, title, keywords, summary, chunks };
  });

  return (query: string, limit = 5) => {
    const phrase = normalizeSearchText(query.slice(0, 500));
    const terms = [
      ...new Set(phrase.split(" ").filter((w) => w && !stopWords.has(w))),
    ];
    if (!terms.length) return { results: [], truncated: false };
    const ranked = index
      .flatMap(({ doc, aliases, title, keywords, summary, chunks }) => {
        const exact =
          title === phrase ||
          normalizeSearchText(doc.slug) === phrase ||
          aliases.includes(phrase);
        return chunks.flatMap((chunk, i) => {
          let score = exact && i === 0 ? 1000 : 0;
          if (chunk.label === phrase) score += 500;
          else if (chunk.label.includes(phrase)) score += 40;
          let local = false;
          for (const term of terms) {
            const heading = chunk.label.includes(term);
            const body = chunk.search_text.includes(term);
            if (heading || body) local = true;
            const weight = heading
              ? 12
              : title.includes(term)
                ? 8
                : keywords.includes(term)
                  ? 5
                  : summary.includes(term)
                    ? 3
                    : body
                      ? 2
                      : 0;
            if (!weight && !exact) return [];
            score += weight;
          }
          if (!local && i > 0) return [];
          return [{ doc, chunk, score: score * (doc.search?.boost ?? 1) }];
        });
      })
      .sort((a, b) => b.score - a.score);
    const results = ranked.slice(0, limit).map(({ doc, chunk }) => {
      const text = chunk.text
        .replace(/^#+[^\n]*\n?/, "")
        .replace(/\s+/g, " ")
        .trim();
      const match = terms
        .map((term) => text.toLowerCase().indexOf(term))
        .filter((pos) => pos >= 0);
      const start = match.length ? Math.max(0, Math.min(...match) - 48) : 0;
      return {
        path: `/docs/${doc.slug}.md`,
        title: doc.title,
        heading: chunk.heading ?? doc.title,
        chunk_id: chunk.id,
        offset: chunk.offset,
        limit: Math.min(chunk.text.length, 20_000),
        url: `https://www.polynet.ai/docs/${chunk.id}`,
        snippet:
          (start ? "…" : "") +
          (text || doc.summary).slice(start, start + 175) +
          (text.length > start + 175 ? "…" : ""),
      };
    });
    return { results, truncated: ranked.length > limit };
  };
}
