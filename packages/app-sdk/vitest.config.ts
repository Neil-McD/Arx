import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/app-sdk/tests/**/*.test.ts"],
  },
});
