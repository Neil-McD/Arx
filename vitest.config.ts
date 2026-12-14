import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "edge-runtime",
    include: ["convex/**/*.test.ts", "scripts/**/*.test.ts", "packages/app-sdk/tests/**/*.test.ts"],
  },
});
