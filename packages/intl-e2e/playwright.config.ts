import { defineConfig, devices } from "@playwright/test";

import { FIXTURE_SERVER, NEXT_URL, START_URL, UI_URL } from "./tests/fixture-mode.ts";

// The test timeout: Playwright's default for the builds, twice it for a dev server, which compiles each route on its
// first request. A timeout is only a hang guard (AGENTS.md, Tests). `timeout: 0` below removes an expectation's own
// timeout in both passes, for `expect` and `expect.poll` alike, so the test's timeout bounds it: an outcome that is
// correct but late passes, and one that never comes still fails, by the test's timeout, naming the expectation and
// what it last received. Here, a server action's result held past 5 s failed at the old 5 s bound and passes now; the
// examples' hydration, navigations and refreshed renders came past 5 s under load, and the fixtures do the same work.
const TIMEOUTS = FIXTURE_SERVER === "dev" ? { timeout: 60_000 } : { timeout: 30_000 };

// The effect/ui fixture's server: Node runs it from source over the client bundle `vite build` wrote, so it has no dev
// server, and the dev pass leaves it out (tests/ui.spec.ts skips there). Its host zone differs from both zones it
// configures (Europe/Oslo, Asia/Tokyo) and from the browser's (tests/ui.spec.ts), so a date formatted in the host's zone
// shows. The effect drift job (scripts/effect-drift-probe.ts) sets INTL_UI_FIXTURE_DIR to a copy of the fixture on the
// packed package and the target effect, and runs tests/ui.spec.ts alone: it then serves that copy, and no other fixture,
// whose builds that run does not make.
const UI_FIXTURE_DIR = process.env.INTL_UI_FIXTURE_DIR;
const UI_SERVER = {
  command: "node src/server.ts",
  cwd: UI_FIXTURE_DIR ?? "fixtures/ui",
  url: `${UI_URL}/`,
  env: { PORT: "3022", TZ: "America/Los_Angeles" },
  reuseExistingServer: false,
  timeout: 120_000,
};

// Serves the production builds scripts/e2e.ts made for the pass, or the fixtures' dev servers in the dev pass. No
// retries: a flake is fixed or deleted.
export default defineConfig({
  testDir: "tests",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [["list"]],
  use: { ...devices["Desktop Chrome"] },
  ...TIMEOUTS,
  expect: { timeout: 0 },
  webServer:
    UI_FIXTURE_DIR === undefined
      ? [
          {
            command:
              FIXTURE_SERVER === "dev"
                ? "../../node_modules/.bin/next dev -p 3020"
                : "../../node_modules/.bin/next start -p 3020",
            cwd: "fixtures/next",
            url: `${NEXT_URL}/parser-only`,
            // `next dev`'s output goes to the run's log, for a repeat of #164's timed-out route handler request. Next writes
            // a matched request's line when the response closes, a client's disconnect included: its status does not mean a
            // response went out, and a server stopped first leaves no line, whatever stage the request reached. Its time
            // starts after the route's first compile, which shows only as a separate `Compiling <route> ...` once compiling
            // passes 3 s; overlapping compiles share that message, naming the batch's first route, not always this one.
            // `application-code` starts when Next's route wrapper is entered, before the route module loads.
            stdout: "pipe",
            reuseExistingServer: false,
            timeout: 120_000,
          },
          {
            command:
              FIXTURE_SERVER === "dev" ? "../../node_modules/.bin/vite dev" : "node .output/server/index.mjs",
            cwd: "fixtures/start",
            url: `${START_URL}/three`,
            env: { PORT: "3021" },
            reuseExistingServer: false,
            timeout: 120_000,
          },
          ...(FIXTURE_SERVER === "dev" ? [] : [UI_SERVER]),
        ]
      : [UI_SERVER],
});
