import { defineConfig } from "vitest/config";

// The workspace scripts' tests (scripts/test), run from the root by `pnpm test:scripts`.
export default defineConfig({
  test: {
    environment: "node",
    include: ["scripts/test/**/*.test.ts"],
  },
});
