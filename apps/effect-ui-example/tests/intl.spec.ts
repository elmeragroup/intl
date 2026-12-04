import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";

import { EXPECTED_TEXT } from "./expected-text.ts";

// The app as a visitor gets it: the production build, the server as `node src/main.ts` in Kiritimati, the browser in
// Pago Pago (playwright.config.ts). Oracle: the text each language's page must hold, written out by hand in
// expected-text.ts (the POs' translations; CLDR's money and dates in the request's zone).

type Locale = keyof typeof EXPECTED_TEXT;

// The Accept-Language a browser in each locale sends: Chromium sends the context's locale, with a region.
const BROWSER_LOCALE = { en: "en-US", nb: "nb-NO", sv: "sv-SE", fi: "fi-FI" } as const satisfies Record<
  Locale,
  string
>;

const LOCALES = ["en", "nb", "sv", "fi"] as const satisfies ReadonlyArray<Locale>;

const ORIGIN = "http://127.0.0.1:3043";

// The browser's zone (and playwright.config.ts's): 19 March at the due instant, where Oslo, the configured zone, has 20
// March, so a client that formats in its host's zone shows.
const BROWSER_ZONE = "Pacific/Pago_Pago";

type Visit = {
  /** The browser's locale, which Chromium sends as Accept-Language. */
  readonly browserLocale: string;
  /** The app's cookies, by name. */
  readonly cookies?: Readonly<Record<string, string>>;
  readonly javaScriptEnabled: boolean;
  /** The browser's zone, when not BROWSER_ZONE. */
  readonly timezoneId?: string;
};

async function contextFor(browser: Browser, visit: Visit): Promise<BrowserContext> {
  const context = await browser.newContext({
    locale: visit.browserLocale,
    timezoneId: visit.timezoneId ?? BROWSER_ZONE,
    javaScriptEnabled: visit.javaScriptEnabled,
  });
  await context.addCookies(
    Object.entries(visit.cookies ?? {}).map(([name, value]) => ({ name, value, url: ORIGIN }))
  );

  return context;
}

// The page's text, as a visitor reads it.
const rendered = async (page: Page) => ({
  title: await page.title(),
  lang: await page.locator("html").getAttribute("lang"),
  language: await page.getByRole("navigation").getAttribute("aria-label"),
  pressed: await page.locator("nav button[aria-pressed=true]").getAttribute("lang"),
  greeting: await page.locator("#greeting").textContent(),
  invoice: await page.locator("#invoice").textContent(),
  addReminder: await page.locator("#add-reminder").textContent(),
  reminders: await page.locator("#reminders").textContent(),
});

// What `rendered` must read for a locale, its due date in `zone`, with `count` reminders.
const expected = (locale: Locale, zone: "oslo" | "pagoPago" = "oslo", count: 0 | 1 | 2 = 0) => ({
  title: EXPECTED_TEXT[locale].title,
  lang: locale,
  language: EXPECTED_TEXT[locale].language,
  pressed: locale,
  greeting: EXPECTED_TEXT[locale].greeting,
  invoice: EXPECTED_TEXT[locale].invoice[zone],
  addReminder: EXPECTED_TEXT[locale].addReminder,
  reminders: EXPECTED_TEXT[locale].reminders[count],
});

// Every page error and console error, where effect/ui and the client entry report a failed hydration.
function collectErrors(page: Page): Array<string> {
  const errors: Array<string> = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(message.text());
    }
  });

  return errors;
}

declare global {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- only an interface merges into the DOM's Window
  interface Window {
    /** The server's marked elements, stashed before the client bundle runs. */
    effectUiExampleServerNodes?: ReadonlyArray<Element | null>;
  }
}

// The elements the hydration spec follows from the server's HTML into the hydrated page.
const MARKED = ["main", "#greeting", "#invoice", "#add-reminder", "#reminders"] as const;

// Whether each button on the page is disabled, in document order: the reminder button, then the four languages. The
// server renders them disabled, since no handler runs before the client adopts them, and each one's instance enables
// it on adoption (app.ts), so all enabled is the page's readiness, as a visitor sees it.
const disabledButtons = (page: Page) =>
  page.locator("button").evaluateAll((buttons) => buttons.map((button) => button.hasAttribute("disabled")));

const ALL_DISABLED = [true, true, true, true, true];
const ALL_ENABLED = [false, false, false, false, false];

// Waits until the client adopted the page: every button enabled.
async function hydrated(page: Page): Promise<void> {
  await expect.poll(() => disabledButtons(page), { message: "every button is enabled" }).toEqual(ALL_ENABLED);
}

// The page with the client bundle held: the server's HTML is parsed and shown, and no script of the app has run until
// `release`, so what a test reads before it is the server's. It returns only once the route holds the bundle's request,
// with every button still disabled. Navigation waits only for the response, since the held module script delays
// DOMContentLoaded.
async function gotoHeld(page: Page): Promise<{ readonly release: () => Promise<void> }> {
  const { promise: released, resolve } = Promise.withResolvers<void>();
  let held = false;
  await page.route(`${ORIGIN}/client.js`, async (route) => {
    held = true;
    await released;
    await route.continue();
  });
  await page.goto("/", { waitUntil: "commit" });
  await expect.poll(() => held, { message: "the route holds the client bundle's request" }).toBe(true);
  await expect(page.locator("#reminders")).toBeAttached();
  expect(await disabledButtons(page)).toEqual(ALL_DISABLED);

  return {
    release: async () => {
      resolve();
      await hydrated(page);
    },
  };
}

test.describe("the server's page, before any JavaScript", () => {
  for (const locale of LOCALES) {
    // Unit under test: server rendering with the request's config (the adapter's locale from Accept-Language,
    // resolveIntlConfig in the page's handler, the config in the root's props), with JavaScript off. Oracle: the
    // locale's text in Oslo, the default zone, from expected-text.ts, and the response's Cache-Control, which a page
    // that varies by cookie and Accept-Language must send so no shared cache keeps one visitor's language for another.
    test(`is in ${locale} when the browser asks for ${BROWSER_LOCALE[locale]}`, async ({ browser }) => {
      const context = await contextFor(browser, {
        browserLocale: BROWSER_LOCALE[locale],
        javaScriptEnabled: false,
      });
      const page = await context.newPage();
      const response = await page.goto("/");

      expect(response?.headers()["cache-control"]).toBe("private, no-store");
      expect(await rendered(page)).toEqual(expected(locale));
      await context.close();
    });
  }

  // Unit under test: the adapter's cookies, which win over Accept-Language, the default zone and the server's host zone.
  // Oracle: Bokmål's text with the due date in Pago Pago, 19 March, where Oslo's is 20 March and the server's host zone,
  // Kiritimati, has 21 March.
  test("takes the locale and zone cookies over Accept-Language and Oslo", async ({ browser }) => {
    const context = await contextFor(browser, {
      browserLocale: BROWSER_LOCALE.fi,
      cookies: { "effect-ui-example-locale": "nb", "effect-ui-example-zone": "Pacific/Pago_Pago" },
      javaScriptEnabled: false,
    });
    const page = await context.newPage();
    await page.goto("/");

    expect(await rendered(page)).toEqual(expected("nb", "pagoPago"));
    await context.close();
  });

  // Unit under test: the client bundle's caching (server.ts's static middleware). Oracle: RFC 9111's freshness rules.
  // `/client.js` keeps its name across builds, and a response with a Last-Modified but no Cache-Control is
  // heuristically fresh (§4.2.2), so a browser runs the previous build's entry, which imports catalog chunks that may no
  // longer exist. `max-age=0` makes it stale at once, so the browser revalidates it on every load.
  test("serves the client bundle's entry for revalidation on every load", async ({ request }) => {
    const response = await request.get("/client.js");

    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("max-age=0");
  });
});

// Two hydrations: English in Oslo, the default zone, from a browser in Pago Pago; and Finnish with the zone cookie's
// Pago Pago from a browser in UTC, both of whose dates (20 March) differ from Pago Pago's (19 March), so a client that
// formats in Oslo or in its own zone instead of the request's shows.
const HYDRATIONS = [
  { locale: "en", zone: "oslo", cookies: {}, timezoneId: BROWSER_ZONE },
  {
    locale: "fi",
    zone: "pagoPago",
    cookies: { "effect-ui-example-zone": "Pacific/Pago_Pago" },
    timezoneId: "UTC",
  },
] as const;

for (const { locale, zone, cookies, timezoneId } of HYDRATIONS) {
  // One page, its client bundle held until the server's text is read, then each step in turn:
  // - Unit under test: the client's handoff (decodeProps, the locale's catalog and zone, the app's `formats`,
  //   hydrateEffect). Oracle: the locale's text in the request's zone from expected-text.ts, which the server's page
  //   must hold and the hydrated page keep.
  // - Unit under test: a reader re-rendering after a message changes its Model. Oracle: the plural's text for each
  //   count, from expected-text.ts, with the rest of the page as it was, read through the count's status role.
  test(`hydrates the ${locale} page to the server's text in its zone, then counts in ${locale}`, async ({
    browser,
  }) => {
    const context = await contextFor(browser, {
      browserLocale: BROWSER_LOCALE[locale],
      cookies,
      timezoneId,
      javaScriptEnabled: true,
    });
    const page = await context.newPage();
    const errors = collectErrors(page);
    const { release } = await gotoHeld(page);
    const served = await rendered(page);
    await page.evaluate((selectors) => {
      window.effectUiExampleServerNodes = selectors.map((selector) => document.querySelector(selector));
    }, MARKED);
    await release();

    await test.step("hydration keeps the server's text, named styles and zone", async () => {
      expect(served).toEqual(expected(locale, zone));
      expect(await rendered(page)).toEqual(served);
    });

    // Unit under test: hydration's adoption of the server's nodes. Oracle: DOM identity, the elements the server sent
    // and the elements on the hydrated page are the same objects, still connected; a client that mounts afresh over
    // the server's HTML replaces them.
    await test.step("hydration adopts the server's elements", async () => {
      const adopted = await page.evaluate(
        (selectors) =>
          selectors.map((selector, index) => {
            const node = window.effectUiExampleServerNodes?.[index];

            return (
              node !== null &&
              node !== undefined &&
              node.isConnected &&
              node === document.querySelector(selector)
            );
          }),
        MARKED
      );

      expect(Object.fromEntries(MARKED.map((selector, index) => [selector, adopted[index]]))).toEqual(
        Object.fromEntries(MARKED.map((selector) => [selector, true]))
      );
    });

    await test.step("a message re-renders translated text", async () => {
      await page.locator("#add-reminder").click();
      await expect(page.getByRole("status")).toHaveText(EXPECTED_TEXT[locale].reminders[1]);
      await page.locator("#add-reminder").click();
      await expect(page.getByRole("status")).toHaveText(EXPECTED_TEXT[locale].reminders[2]);
      expect(await rendered(page)).toEqual(expected(locale, zone, 2));
    });

    expect(errors).toEqual([]);
    await context.close();
  });
}

// Unit under test: the locale switch (SwitchLocale over createLocaleSwitcher: the locale cookie, then a reload), from a
// browser whose Accept-Language picks Bokmål, so the page after each switch proves the stored choice won over the
// header. Oracle: each locale's text from expected-text.ts, the cookie's value, and the counter in the new locale,
// which proves the client loaded that locale's catalog: the hydrated page re-renders with the client's catalog, so a
// locale whose loader imports another locale's PO shows that locale's text.
test("switches the language with the switcher, over the browser's own", async ({ browser }) => {
  const context = await contextFor(browser, { browserLocale: BROWSER_LOCALE.nb, javaScriptEnabled: true });
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto("/");
  await hydrated(page);
  expect(await rendered(page)).toEqual(expected("nb"));

  // Each switch waits on the last one's reload, so they run in turn.
  const switchTo = (locale: Locale, name: string) =>
    test.step(`to ${locale}`, async () => {
      await page.getByRole("button", { name }).click();
      // The reload's document: its `lang` is the new locale's, and it hydrates again.
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await hydrated(page);
      expect(await rendered(page)).toEqual(expected(locale));
      const cookies = await context.cookies(ORIGIN);
      expect(cookies.find(({ name: cookie }) => cookie === "effect-ui-example-locale")?.value).toBe(locale);
      await page.locator("#add-reminder").click();
      await expect(page.locator("#reminders")).toHaveText(EXPECTED_TEXT[locale].reminders[1]);
    });

  await switchTo("en", "English");
  await switchTo("sv", "Svenska");
  await switchTo("fi", "Suomi");

  expect(errors).toEqual([]);
  await context.close();
});
