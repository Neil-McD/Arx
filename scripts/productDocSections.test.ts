import { expect, test } from "vitest";
import { PRODUCT_DOCS_CATALOG } from "../shared/productDocsCatalog.generated";
import { buildChunks, createDocSearch } from "../shared/productDocSections";
import index from "../docs/product/generated/index.json";

const search = createDocSearch(PRODUCT_DOCS_CATALOG);

test.each([
  [
    "Can I keep Whop?",
    "guides/connect-your-app#sync-stripe-or-whop-without-writing-code",
  ],
  [
    "verify a paid membership",
    "guides/connect-your-app#verify-a-paid-membership",
  ],
  ["milestones", "guides/connect-your-app#member-milestones"],
  [
    "How do I bundle a workshop with my app?",
    "guides/connect-your-app#honor-existing-purchases-of-a-shared-bundle",
  ],
  [
    "Can I put the community on my domain?",
    "guides/build-a-connected-member-app#build-a-landing-page-or-member-app-on-your-domain",
  ],
])("public guide search answers %s with a link to the section", (query, id) => {
  const hit = search(query).results[0];
  expect(hit.chunk_id).toBe(id);
  expect(hit.url).toBe("https://www.polynet.ai/docs/" + id);
  expect(hit.path).toBe("/docs/" + id.split("#")[0] + ".md");
  const doc = index.docs.find(
    (item) => hit.path === "/docs/" + item.slug + ".md",
  )!;
  expect(doc.content.slice(hit.offset, hit.offset + hit.limit)).toEqual(
    doc.chunks.find((chunk) => chunk.id === id)?.text,
  );
  expect(hit.snippet.length).toBeLessThan(180);
});

test("search links stay aligned across the web and MCP versions of each guide", () => {
  expect(PRODUCT_DOCS_CATALOG.map((doc) => doc.slug)).toEqual(
    index.docs.map((doc) => doc.slug),
  );
  for (const doc of PRODUCT_DOCS_CATALOG) {
    const web = index.docs.find((item) => item.slug === doc.slug)!;
    expect(doc.content).toEqual(web.content);
    expect(doc.search).toMatchObject({
      aliases: web.search.aliases,
      keywords: web.search.keywords,
      queries: web.search.queries,
      boost: web.search.boost,
    });
    expect(buildChunks(doc.slug, doc.content)).toEqual(web.chunks);
  }
  expect(
    buildChunks("guide", "# Intro\n## Access\n## Access").map((s) => s.id),
  ).toEqual(["guide#intro", "guide#access", "guide#access-2"]);
});

test("search is bounded and stays in the public manifest", () => {
  expect(search("roles", 1)).toMatchObject({ truncated: true });
  expect(search("roles", 1).results).toHaveLength(1);
  expect(search("community").results).toHaveLength(5);
  for (const query of ["", "?", "the", "private-never-indexed-53875"])
    expect(search(query).results).toEqual([]);
});
