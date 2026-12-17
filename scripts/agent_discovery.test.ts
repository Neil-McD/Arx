import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { acceptLiveAuthServerMetadata, authServerMetadataUrl } from "../shared/mcpAuthServerMetadata";
import { buildProductDocsArtifacts } from "./generate_product_docs_index";

const ISSUER = "https://fair-spirit-54.authkit.app";
const live = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/oauth2/authorize`,
  token_endpoint: `${ISSUER}/oauth2/token`,
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
};

test("AI apps get the sign-in server's own live settings, as they are", () => {
  expect(authServerMetadataUrl(`${ISSUER}/`)).toBe(`${ISSUER}/.well-known/oauth-authorization-server`);
  const accepted = acceptLiveAuthServerMetadata(live, ISSUER);
  expect(accepted).toEqual(live);
  // The newer client registration WorkOS supports is passed on.
  expect(accepted?.client_id_metadata_document_supported).toBe(true);
});

test("anything that isn't the same issuer's complete settings falls back to Polynet's own copy", () => {
  expect(acceptLiveAuthServerMetadata({ ...live, issuer: "https://evil.example" }, ISSUER)).toBeNull();
  expect(acceptLiveAuthServerMetadata({ issuer: ISSUER }, ISSUER)).toBeNull();
  expect(acceptLiveAuthServerMetadata(null, ISSUER)).toBeNull();
  expect(acceptLiveAuthServerMetadata([live], ISSUER)).toBeNull();
  expect(acceptLiveAuthServerMetadata("nope", ISSUER)).toBeNull();
});

test("llms.txt tells AI tools what Polynet is, how to build/connect apps, and where to connect, without prices", () => {
  const text = readFileSync("apps/web/public/llms.txt", "utf8");
  expect(text.startsWith("# Polynet\n")).toBe(true);
  expect(text).toContain("https://www.polynet.ai/runtime/mcp");
  expect(text).toContain("https://www.polynet.ai/.well-known/oauth-protected-resource");
  expect(text).toContain("https://www.polynet.ai/docs/guides/build-a-connected-member-app.md");
  expect(text).toContain("https://www.polynet.ai/docs/guides/connect-your-app.md");
  expect(text).toContain("https://www.polynet.ai/llms-full.txt");
  expect(text).not.toMatch(/\$\d/);
});

test("all product docs are indexed in manifest.json and generated llms artifacts stay in sync", () => {
  const artifacts = buildProductDocsArtifacts();
  expect(artifacts.index.docs.some((d) => d.slug === "guides/build-a-connected-member-app")).toBe(true);
  expect(readFileSync("docs/product/generated/index.json", "utf8")).toBe(artifacts.indexJson);
  expect(readFileSync("docs/product/llms.txt", "utf8")).toBe(artifacts.llmsTxt);
  expect(readFileSync("apps/web/public/llms.txt", "utf8")).toBe(artifacts.llmsTxt);
  expect(readFileSync("docs/product/llms-full.txt", "utf8")).toBe(artifacts.llmsFullTxt);
  expect(readFileSync("shared/productDocsCatalog.generated.ts", "utf8")).toBe(artifacts.catalogTs);
});
