import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { EXPECTED, LOCALES, PAGES, titleOf } from "./expected-text.ts";
import type { ExpectedText } from "./expected-text.ts";
import {
  COOKIES,
  ORIGIN,
  adopted,
  appText,
  asOfTime,
  collectErrors,
  contextFor,
  detailsOf,
  gotoHeld,
} from "./visit.ts";

// The app's pages as a visitor gets them: the production build, the server as `node src/main.ts` in Kiritimati, the
// browser in Pago Pago (playwright.config.ts). Oracle: each locale's text, written out by hand in expected-text.ts.

// A key figure's change sentence, in the visible card its label names: the card's second paragraph of text after the
// figure, the line with the trend icon.
const kpiChange = async (page: Page, label: string) =>
  page
    .locator("[data-slot=card]")
    .filter({ visible: true, has: page.getByText(label, { exact: true }) })
    .locator("p:has(svg) > span")
    .textContent();

// The welcome's sentences, in the panel its heading names, in their order.
const welcomeSentences = (page: Page, text: ExpectedText) =>
  page
    .locator("[data-slot=frame]")
    .filter({ has: page.getByRole("heading", { name: text.welcomeTitle, exact: true }) })
    .locator("[data-slot=frame-panel] p");

// The overview's figures a visitor reads, by what they name.
const overviewText = async (page: Page, text: ExpectedText) => ({
  welcome: await welcomeSentences(page, text).nth(0).textContent(),
  alerts: await welcomeSentences(page, text).nth(1).textContent(),
  review: await welcomeSentences(page, text).nth(2).textContent(),
  sent: await detailsOf(page, text.terms.sent).textContent(),
  due: await detailsOf(page, text.terms.due).textContent(),
  areas: await detailsOf(page, text.terms.priceAreas).textContent(),
  consumptionChange: await kpiChange(page, text.kpiLabels.consumption),
  solarChange: await kpiChange(page, text.kpiLabels.solar),
});

const expectedOverview = (text: ExpectedText) => ({
  welcome: text.welcome,
  alerts: text.alerts,
  review: text.review,
  sent: text.sent,
  due: text.due,
  areas: text.areas,
  consumptionChange: text.consumptionChange,
  solarChange: text.solarChange,
});

test.describe("the server's pages, before any JavaScript", () => {
  for (const locale of LOCALES) {
    const text: ExpectedText = EXPECTED[locale];

    for (const { path, name } of PAGES) {
      // Unit under test: server rendering of each route in the request's language (the adapter's locale from
      // Accept-Language, resolveIntlConfig in the page's handler, the config in the root's props, the Router's route),
      // with scripts off. Oracle: the locale's names, title and `lang` from expected-text.ts; the sidebar marks the
      // page it shows, and only that one; and RFC 9111's rule for a response that varies by cookie and Accept-Language,
      // which no shared cache may keep for another visitor (`private`) and no browser may reuse (`no-store`).
      test(`renders ${path} in ${locale} when the browser asks for ${text.browserLocale}`, async ({
        browser,
      }) => {
        const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "off" });
        const page = await context.newPage();
        const response = await page.goto(path);

        expect(response?.status()).toBe(200);
        expect(response?.headers()["cache-control"]).toBe("private, no-store");
        await expect(page).toHaveTitle(titleOf(text, text[name]));
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(text[name]);
        await expect(page.locator("[data-slot=breadcrumb-page]")).toHaveText(text[name]);
        await expect(page.locator("[data-slot=sidebar] [aria-current=page]")).toHaveText(text[name]);
        await expect(page.locator("[data-slot=sidebar] [aria-current=page]")).toHaveAttribute("href", path);
        await context.close();
      });
    }

    // Unit under test: the not-found route (the Router's fallback, the 404 status, its localized page). Oracle: RFC
    // 9110 §15.5.5's status for a path no resource lives at, the locale's text from expected-text.ts, and a sidebar
    // that marks no page, since the visitor is on none of them.
    test(`answers an unknown path with a 404 page in ${locale}`, async ({ browser }) => {
      const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "off" });
      const page = await context.newPage();
      const response = await page.goto("/no-such-page");

      expect(response?.status()).toBe(404);
      expect(response?.headers()["cache-control"]).toBe("private, no-store");
      await expect(page).toHaveTitle(titleOf(text, text.notFound));
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.notFound);
      await expect(page.locator("[data-slot=breadcrumb-page]")).toHaveText(text.notFound);
      await expect(page.locator("#app-content")).toContainText(text.notFoundDetail);
      await expect(page.locator("[data-slot=sidebar] [aria-current]")).toHaveCount(0);
      await context.close();
    });

    // Unit under test: the server's routing of a path no page owns (server.ts: the path as the request gave it, never
    // parsed again as a URL, and a redirect only to a page's normal form). Oracle: RFC 9110 §15.5.5's 404 at the path
    // asked, never a 301 whose Location a browser could read as another host (`//evil.example/x` is a scheme-relative
    // URL, RFC 3986 §4.2), and the locale's not-found heading from expected-text.ts; a known page with a trailing slash
    // still moves to its normal form.
    for (const path of [
      "/no-such-page/",
      "//evil.example/x",
      "//evil.example/x/",
      "/%2F%2Fevil.example/x/",
      // A URL parser reads `evil.example` as the host and `/invoices` as the path: the server resolves the path as the
      // browser's Router reads `location`, where no page owns it.
      "//evil.example/invoices",
    ]) {
      test(`answers ${path} with the 404 page in ${locale}, never a redirect`, async ({ request }) => {
        const response = await request.get(`${ORIGIN}${path}`, {
          headers: { "accept-language": text.browserLocale },
          maxRedirects: 0,
        });

        expect(response.status()).toBe(404);
        expect(response.headers().location).toBeUndefined();
        expect(response.headers()["cache-control"]).toBe("private, no-store");
        expect(await response.text()).toContain(`>${text.notFound}</h1>`);
      });
    }

    // Unit under test: the overview's figures as the server formats them (relative time from the data's own moment,
    // the run's due date in the request's zone, the price areas as a list, the KPI changes as signed percentages).
    // Oracle: the locale's text from expected-text.ts, CLDR's formats written out per case, in Oslo, the default zone.
    test(`formats the overview's figures in ${locale}, in Oslo`, async ({ browser }) => {
      const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "off" });
      const page = await context.newPage();
      await page.goto("/");

      expect(await overviewText(page, text)).toEqual(expectedOverview(text));
      await expect(asOfTime(page)).toHaveText(text.asOf.oslo);
      await expect(detailsOf(page, text.terms.invoiced)).toHaveText(text.invoiced);
      // The price alert's moment, 12:45 in Oslo on 29 March (summer time, UTC+2), as src/data/activity.ts states it.
      await expect(page.locator('time[datetime="2026-03-29T10:45:00.000Z"]')).toHaveText(text.alertAge);
      // The charts render on the server: their frames are in the HTML before any script.
      await expect(page.locator("[data-slot=chart]").first()).toBeAttached();
      await context.close();
    });
  }

  // Unit under test: the adapter's cookies, which win over Accept-Language, the default zone and the server's host
  // zone. Oracle: Bokmål's text with the overview's moment in Pago Pago, 00:20 on 29 March, where Oslo's is 13:20 and
  // Kiritimati, the server's host zone, has 30 March.
  test("takes the locale and zone cookies over Accept-Language and Oslo", async ({ browser }) => {
    const context = await contextFor(browser, {
      browserLocale: EXPECTED.fi.browserLocale,
      cookies: { [COOKIES.locale]: "nb", [COOKIES.zone]: "Pacific/Pago_Pago" },
      scripts: "off",
    });
    const page = await context.newPage();
    await page.goto("/");

    await expect(page.locator("html")).toHaveAttribute("lang", "nb");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(EXPECTED.nb.overview);
    await expect(asOfTime(page)).toHaveText(EXPECTED.nb.asOf.pagoPago);
    await context.close();
  });

  // Unit under test: the stylesheet and theme the server's HTML carries (Tailwind over Fuse's CSS, with `@source` on
  // fuse-effect's components). Oracle: CSS's initial values, which an element no rule styles keeps: a link is `inline`,
  // and Fuse's sidebar button, an `<a>`, is a `flex` row only if its utility classes, written in fuse-effect's source,
  // reached the stylesheet; and the theme attributes Fuse's tokens select on, which `<html>` must carry for the first
  // paint.
  test("styles the page before any JavaScript", async ({ browser }) => {
    const context = await contextFor(browser, { browserLocale: "en-US", scripts: "off" });
    const page = await context.newPage();
    await page.goto("/");

    await expect(page.locator("link[rel=stylesheet]")).toHaveAttribute("href", "/client.css");
    await expect(page.locator("[data-slot=sidebar-menu-button]").first()).toHaveCSS("display", "flex");
    await expect(page.locator("html")).toHaveAttribute("data-theme-identity", "neutral");
    await expect(page.locator("html")).toHaveAttribute("data-theme-brand", "fkas");
    await context.close();
  });

  // Unit under test: the stylesheet's `@source` on Fuse's installed package, the only place Tailwind finds the class
  // names Fuse's components carry. Oracle: Fuse's sidebar widths, read from its source: a collapsed sidebar's gap is
  // `--sidebar-width-icon` (3rem) plus `--spacing(4)` (1rem), 64px at the default 16px root, and an open one's is
  // `--sidebar-width`, 16rem, 256px. The collapsed width's class is written in Fuse's package and nowhere in the app's
  // sources, so a stylesheet that does not scan the package leaves the gap at its open width.
  for (const [open, width] of [
    ["false", "64px"],
    ["true", "256px"],
  ] as const) {
    test(`draws the sidebar ${open === "true" ? "open" : "collapsed"} at Fuse's width before any JavaScript`, async ({
      browser,
    }) => {
      const context = await contextFor(browser, {
        browserLocale: "en-US",
        cookies: { [COOKIES.sidebar]: open },
        scripts: "off",
      });
      const page = await context.newPage();
      await page.goto("/");

      await expect(page.locator("[data-slot=sidebar-gap]")).toHaveCSS("width", width);
      await context.close();
    });
  }

  // Unit under test: the client bundle's and the stylesheet's caching (server.ts's static middleware). Oracle: RFC
  // 9111's freshness rules. `/client.js` and `/client.css` keep their names across builds, and a response with a
  // Last-Modified but no Cache-Control is heuristically fresh (§4.2.2), so a browser runs the previous build's entry,
  // which imports catalog chunks that may no longer exist. `max-age=0` makes each stale at once, so the browser
  // revalidates it on every load.
  for (const asset of ["/client.js", "/client.css"]) {
    test(`serves ${asset} for revalidation on every load`, async ({ request }) => {
      const response = await request.get(asset);

      expect(response.status()).toBe(200);
      expect(response.headers()["cache-control"]).toBe("max-age=0");
    });
  }
});

test.describe("hydration", () => {
  // Unit under test: the color scheme's bootstrap, the inline script in the head that sets `data-theme` before the
  // stylesheet paints. Oracle: the browser's preferred scheme, which Playwright sets per context, read with the client
  // bundle still held, so no script of the app's bundle has run: a scheme set only by the bundle would flash.
  test("sets the color scheme before the client bundle runs", async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: "dark", locale: "en-US" });
    const page = await context.newPage();
    const { release } = await gotoHeld(page, "/");

    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await release();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await context.close();
  });

  // Unit under test: the head script follows the system until Fuse's browser layer takes over. Oracle: the scheme
  // Playwright emulates, overridden by a preference another tab stores until that tab clears it. A system change
  // alone would also pass with only the head script or with Fuse listening on the wrong storage key.
  test("follows the system and another tab's color scheme while the page is open", async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: "light", locale: "en-US" });
    const page = await context.newPage();
    const html = page.locator("html");
    const { release } = await gotoHeld(page, "/");

    await expect(html).toHaveAttribute("data-theme", "light");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(html).toHaveAttribute("data-theme", "dark");
    await release();
    await page.emulateMedia({ colorScheme: "light" });
    await expect(html).toHaveAttribute("data-theme", "light");

    const other = await context.newPage();
    await other.goto("/settings");
    await other.evaluate(() => localStorage.setItem("effect-ui-example-color-scheme", "dark"));
    await expect(html).toHaveAttribute("data-theme", "dark");
    await other.evaluate(() => localStorage.removeItem("effect-ui-example-color-scheme"));
    await expect(html).toHaveAttribute("data-theme", "light");

    await page.emulateMedia({ colorScheme: "dark" });
    await expect(html).toHaveAttribute("data-theme", "dark");
    await context.close();
  });

  for (const locale of LOCALES) {
    const text: ExpectedText = EXPECTED[locale];

    for (const path of [...PAGES.map((route) => route.path), "/no-such-page"]) {
      // The page loads with its client bundle held until the server's text is read. Unit under test: the client's
      // handoff (decodeProps, the locale's catalog and zone, the app's `formats`, hydrateEffect). Oracle: the server's
      // own text, which the hydrated page must keep; DOM identity, the heading the server sent and the heading on the
      // hydrated page are the same element, so the client adopted the server's nodes and did not mount afresh; and no
      // error from the browser, where effect/ui reports a mismatch. The not-found page's 404 is the browser's one
      // expected report.
      test(`hydrates ${path} in ${locale} to the server's text`, async ({ browser }) => {
        const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
        const page = await context.newPage();
        const errors = collectErrors(page);
        const { release } = await gotoHeld(page, path);
        const served = await appText(page);
        const heading = await page.getByRole("heading", { level: 1 }).elementHandle();
        await release();

        expect(await appText(page)).toBe(served);
        expect(
          await heading.evaluate((node) => node.isConnected && node === document.querySelector("h1"))
        ).toBe(true);
        expect(path === "/no-such-page" ? errors.filter((error) => !error.includes("404")) : errors).toEqual(
          []
        );
        await context.close();
      });
    }
  }

  // Unit under test: the server's normal form for a page asked with a trailing slash. Oracle: RFC 9110 §15.4.2's 301,
  // with the page's own path as its Location, and RFC 3986 §3.4's query, part of what was asked, which the normal form
  // of the path keeps as the request gave it.
  for (const [asked, normal] of [
    ["/invoices/", "/invoices"],
    ["/invoices/?ref=statement", "/invoices?ref=statement"],
  ] as const) {
    test(`moves ${asked} to its normal form, ${normal}`, async ({ request }) => {
      const response = await request.get(`${ORIGIN}${asked}`, { maxRedirects: 0 });

      expect(response.status()).toBe(301);
      expect(response.headers().location).toBe(normal);
    });
  }

  // Unit under test: the client's zone, the request's from the zone cookie, carried in the config the server put in
  // the root's props. Oracle: the overview's moment in Pago Pago, 00:20 on 29 March, from a browser in UTC, where it is
  // 11:20, and a server in Kiritimati, where it is 30 March: a client that formats in Oslo or in its own zone shows.
  test("hydrates the overview's moment in the zone cookie's zone", async ({ browser }) => {
    const context = await contextFor(browser, {
      browserLocale: EXPECTED.fi.browserLocale,
      cookies: { [COOKIES.zone]: "Pacific/Pago_Pago" },
      scripts: "on",
      timezoneId: "UTC",
    });
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.goto("/");
    await adopted(page);

    await expect(asOfTime(page)).toHaveText(EXPECTED.fi.asOf.pagoPago);
    expect(errors).toEqual([]);
    await context.close();
  });
});

// The market's calendar is Oslo's: a day, a month and the billing period are Oslo's whatever zone the visitor is in,
// and only an instant (the spot price's quarter-hours) moves with the request's zone.
test.describe("the market's calendar in any zone", () => {
  // Each chart in the overview's order, its full rows read from the table Fuse renders beside the plot: the first and
  // last x labels and the row count. Oracle: the data's own span, stated here. March 2026 has 31 days; 29 March,
  // the spot day, is Oslo's switch to summer time, 23 hours of 4 quarter-hours each; the energy chart runs from
  // March 2025 to February 2026. A spot quarter-hour starts at 00:00 Oslo time (23:00 UTC on 28 March) and the last at
  // 23:45 Oslo time (21:45 UTC): 12:00 PM and 10:45 AM in Pago Pago (UTC−11), 11:00 PM and 11:45 PM in Troll, which
  // moves from UTC to UTC+2 at 01:00 UTC that night. A day or month bucketed in the request's zone mislabels March as
  // February in Pago Pago, shifts the energy chart's first month, or merges two days into one row.
  const ZONES = [
    { zone: "Pacific/Pago_Pago", spot: ["12:00 PM", "10:45 AM"] },
    { zone: "Antarctica/Troll", spot: ["11:00 PM", "11:45 PM"] },
  ] as const;
  for (const { zone, spot } of ZONES) {
    for (const scripts of ["off", "on"] as const) {
      // Unit under test: the overview's charts and the invoices' billing period, bucketed and labelled on Oslo's
      // calendar, server-rendered (scripts off) and after hydration (on).
      test(`keeps March as March and February's run from 1 February with the zone cookie at ${zone}, scripts ${scripts}`, async ({
        browser,
      }) => {
        const context = await contextFor(browser, {
          browserLocale: EXPECTED.en.browserLocale,
          cookies: { [COOKIES.zone]: zone },
          scripts,
          timezoneId: "UTC",
        });
        const page = await context.newPage();
        const errors = collectErrors(page);
        await page.goto("/");
        if (scripts === "on") {
          await adopted(page);
        }

        const charts = page.locator("[data-slot=chart]");
        const expected = [
          { rows: 31, first: "March 1", last: "March 31" },
          { rows: 92, first: spot[0], last: spot[1] },
          { rows: 12, first: "Mar 2025", last: "Feb 2026" },
        ];
        await expect(charts).toHaveCount(expected.length);
        await Promise.all(
          expected.map(async (chart, index) => {
            const rows = charts.nth(index).locator("[data-slot=chart-table] tbody tr");
            await expect(rows).toHaveCount(chart.rows);
            await expect(rows.first().locator("th, td").first()).toHaveText(chart.first);
            await expect(rows.last().locator("th, td").first()).toHaveText(chart.last);
          })
        );

        await page.goto("/invoices");
        if (scripts === "on") {
          await adopted(page);
        }
        await expect(detailsOf(page, EXPECTED.en.terms.billingPeriod)).toHaveText(EXPECTED.en.period);
        expect(errors).toEqual([]);
        await context.close();
      });
    }
  }
});
