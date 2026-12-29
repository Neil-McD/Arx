import { defineConfig } from "vitest/config";

// Only this explicit command may create genuine test transactions.
export default defineConfig({
  test: {
    environment: "node",
    include: ["scripts/stripe-sandbox/journey.sandbox.ts"],
    testTimeout: 1_200_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
