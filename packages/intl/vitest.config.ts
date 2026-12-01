import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const path = (file: string) => fileURLToPath(new URL(`./${file}`, import.meta.url));

// Both trees' tests import the runtime by name, as an app would (the extractor keys off the specifier): its source, so
// the keys the tools extract and the keys the runtime looks up come from the code under test without a build. The
// formatter is the one exception: every test formats through the build that reaches browsers, which cannot parse
// (turbo.json builds before tests).
const runtimeAliases = [
  { find: /^@elmeragroup\/intl\/core$/u, replacement: path("src/core.ts") },
  { find: /^@elmeragroup\/intl\/internal\/message$/u, replacement: path("src/message.ts") },
  { find: /^@elmeragroup\/intl\/internal\/icu$/u, replacement: path("src/icu.ts") },
  { find: /^@elmeragroup\/intl\/internal\/catalog$/u, replacement: path("src/catalog.ts") },
  { find: /^@elmeragroup\/intl\/internal\/formatter$/u, replacement: path("dist/internal/formatter.js") },
  { find: /^@elmeragroup\/intl\/(react|internal\/react-client)$/u, replacement: path("src/react.tsx") },
  { find: /^@elmeragroup\/intl\/server$/u, replacement: path("src/server.ts") },
  { find: /^@elmeragroup\/intl\/effect$/u, replacement: path("src/effect.ts") },
];

export default defineConfig({
  test: {
    projects: [
      {
        resolve: {
          alias: [
            ...runtimeAliases,
            // The request config the server entries read, which under `react-server` is the request module an app's
            // build plugin aliases (Next: withIntl to `intl/request.ts`): both specifiers are a fixture here, so the
            // server entries read a request as they do in an app. public-surface.test.ts reaches the built stub through
            // `/server`, in a plain Node process.
            {
              find: /^@elmeragroup\/intl\/internal\/request-(config|module)$/u,
              replacement: path("test/request-config.ts"),
            },
          ],
        },
        test: {
          name: "runtime",
          environment: "node",
          include: ["test/**/*.test.{ts,tsx}"],
          // The date checks prove the configured zone wins, so the host zone must differ from it.
          env: { TZ: "America/Los_Angeles" },
        },
      },
      {
        resolve: { alias: runtimeAliases },
        test: {
          name: "tools",
          environment: "node",
          include: ["tools/test/**/*.test.{ts,tsx}"],
        },
      },
    ],
  },
});
