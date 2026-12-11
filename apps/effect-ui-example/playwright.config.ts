import { defineConfig, devices } from "@playwright/test";

// The specs run against the production build `pnpm e2e` makes: Node runs the server from source over the client bundle
// `vite build` wrote. The overview's moment is 13:20 on 29 March in Oslo, the configured zone; the server runs in
// Kiritimati (UTC+14), where it is already 30 March, and the browser in Pago Pago (UTC-11), where it is 00:20 on 29
// March, so a date or time that renders in either host's zone shows, and the zone cookie's Pago Pago differs from both
// Oslo and the server's host. Port 3043: the intl-e2e fixtures hold 3020 to 3022, the examples' and the docs' dev
// servers 3030 to 3034, the Next and Start examples' specs 3040 and 3041, the docs' 3042. The server binds 127.0.0.1
// only. No retries: a flake is fixed or deleted.
export default defineConfig({
  testDir: "tests",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  // A timeout is only a hang guard (AGENTS.md, Tests). `timeout: 0` removes an expectation's own timeout, so the test's
  // timeout bounds it: an outcome that is correct but late under load passes, and one that never comes still fails, by
  // the test's timeout, naming the expectation and what it last received.
  expect: { timeout: 0 },
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: "http://127.0.0.1:3043",
    locale: "en-US",
    timezoneId: "Pacific/Pago_Pago",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node src/main.ts",
    url: "http://127.0.0.1:3043/",
    env: { PORT: "3043", TZ: "Pacific/Kiritimati" },
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
