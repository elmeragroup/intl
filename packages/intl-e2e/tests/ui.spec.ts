import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { IntlMessageFormat } from "intl-messageformat";

import { FIXTURE_RUNTIME, FIXTURE_SERVER, UI_URL } from "./fixture-mode.ts";

// The effect/ui fixture (fixtures/ui): its server renders the app with the request's config, and its client hydrates
// that HTML with the decoded locale and zone, the locale's catalog and the app's `formats`.
//
// Oracles: the fixture's sources and nb.po's translations, copied here, formatted by IntlMessageFormat in the
// request's zone with the fixture's named styles, also copied, so a fixture that changes either fails here rather than
// moving its own expectation; and hand-written fragments for the day and time each zone gives the instant.
const BUILD = `${FIXTURE_RUNTIME} packages, ${FIXTURE_SERVER}`;

// fixtures/ui/src/intl/formats.ts, copied.
const FORMATS = {
  dateTime: {
    short: { year: "numeric", month: "short", day: "numeric" },
    clock: { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
  },
  number: { price: { style: "currency", currency: "NOK" } },
} as const;

// fixtures/ui/src/app.ts's instant and figure, copied: 23:30 UTC on 4 March.
const DUE_AT = new Date(Date.UTC(2026, 2, 4, 23, 30));
const TOTAL = 1234.5;

const GREETING = "Hi {name}, you owe {total, number, price}";
const DUE = "Due {due, date, short} at {due, time, clock}";
const COUNT = "Clicked {count, plural, one {# time} other {# times}}";
const ADD = "Add one";
const TITLE = "Customer portal";

// fixtures/ui/src/intl/nb.po, copied.
const NB = {
  [GREETING]: "Hei {name}, du skylder {total, number, price}",
  [DUE]: "Forfaller {due, date, short} kl. {due, time, clock}",
  [COUNT]: "Klikket {count, plural, one {# gang} other {# ganger}}",
  [ADD]: "Legg til én",
  [TITLE]: "Kundeportal",
} as const;

// The browser's zone, which differs from both configured zones and from the server's host zone
// (playwright.config.ts): the instant is 18:30 on 4 March here, so a client that formats in its host's zone shows.
const BROWSER_ZONE = "America/New_York";
test.use({ timezoneId: BROWSER_ZONE });

type Visit = {
  readonly name: string;
  /** The browser's locale, which Chromium sends as Accept-Language (it overrides an extra header of that name). */
  readonly browserLocale: string;
  /** The request's cookies. */
  readonly cookie: string;
  /** What the adapter must resolve them to. */
  readonly locale: "en" | "nb";
  readonly zone: string;
  /** The day and time the instant falls on in `zone`, hand-written. */
  readonly dueFragments: ReadonlyArray<string>;
};

const VISITS: ReadonlyArray<Visit> = [
  {
    // No cookie: Accept-Language asks for Nynorsk, which the adapter takes as Bokmål. Oslo, the default zone.
    name: "nb in Oslo",
    browserLocale: "nn-NO",
    cookie: "",
    locale: "nb",
    zone: "Europe/Oslo",
    dueFragments: ["5. mars 2026", "00:30"],
  },
  {
    // The cookies win over Accept-Language, which asks for Bokmål. The zone is percent-encoded, as a browser's
    // `encodeURIComponent` writes it, so the adapter must decode it.
    name: "en in Tokyo",
    browserLocale: "nb-NO",
    cookie: "locale=en; zone=Asia%2FTokyo",
    locale: "en",
    zone: "Asia/Tokyo",
    dueFragments: ["Mar 5, 2026", "08:30"],
  },
];

const format = (
  visit: Visit,
  source: keyof typeof NB,
  values: Readonly<Record<string, Date | number | string>> = {}
) =>
  String(
    new IntlMessageFormat(
      visit.locale === "en" ? source : NB[source],
      visit.locale,
      { date: FORMATS.dateTime, time: FORMATS.dateTime, number: FORMATS.number },
      {
        formatters: {
          getNumberFormat: (locales, options) => new Intl.NumberFormat(locales, options),
          getDateTimeFormat: (locales, options) =>
            new Intl.DateTimeFormat(locales, { ...options, timeZone: visit.zone }),
          getPluralRules: (locales, options) => new Intl.PluralRules(locales, options),
        },
      }
    ).format(values)
  );

// The page's text as the visit's request must render it.
const expected = (visit: Visit, count = 0) => ({
  greeting: format(visit, GREETING, { name: "Kari", total: TOTAL }),
  due: format(visit, DUE, { due: DUE_AT }),
  add: format(visit, ADD),
  count: format(visit, COUNT, { count }),
});

const rendered = async (page: Page) => ({
  greeting: await page.locator("#greeting").textContent(),
  due: await page.locator("#due").textContent(),
  add: await page.locator("#add").textContent(),
  count: await page.locator("#count").textContent(),
});

const contextFor = (browser: Browser, visit: Visit, javaScriptEnabled: boolean): Promise<BrowserContext> =>
  browser.newContext({
    timezoneId: BROWSER_ZONE,
    locale: visit.browserLocale,
    extraHTTPHeaders: visit.cookie === "" ? {} : { cookie: visit.cookie },
    javaScriptEnabled,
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
    intlE2eServerNodes?: ReadonlyArray<Element | null>;
  }
}

const MARKED = ["#app main", "#greeting", "#due", "#add", "#count"] as const;

// The page with the client bundle held: the server's HTML is parsed and shown, and no script of the app has run until
// `release`. It returns only once the route holds the bundle's request and <html> carries no hydration marker, so the
// nodes a test reads before `release` are the server's. Navigation waits only for the response, since the held module
// script delays DOMContentLoaded.
async function gotoHeld(page: Page): Promise<{ readonly release: () => Promise<void> }> {
  const { promise: released, resolve } = Promise.withResolvers<void>();
  let held = false;
  await page.route(`${UI_URL}/client.js`, async (route) => {
    held = true;
    await released;
    await route.continue();
  });
  await page.goto(`${UI_URL}/`, { waitUntil: "commit" });
  await expect.poll(() => held, { message: "the route holds the client bundle's request" }).toBe(true);
  await expect(page.locator("#count")).toBeAttached();
  expect(await page.locator("html").getAttribute("data-hydrated")).toBeNull();

  return {
    release: async () => {
      resolve();
      await expect(page.locator("html")).toHaveAttribute("data-hydrated", "true");
    },
  };
}

test.describe(`ui fixture, ${BUILD}`, () => {
  test.skip(FIXTURE_SERVER === "dev", "the effect/ui fixture serves its production build only");

  // Unit under test: server rendering with the request's config (resolveIntlConfig in an HttpRouter handler, the config
  // in the root's props), with no JavaScript in the browser. Oracle: each visit's text formatted by IntlMessageFormat in
  // its own locale and zone, the hand-written day and time of the instant in that zone, the catalog's title, and the
  // visit's `lang`. The two requests meet in the server's `pair` rendezvous between resolving their config and
  // rendering, so both configs are resolved before either render starts: a config held outside the request reaches the
  // other one.
  test("serves two concurrent requests each translated in its own locale and zone, before any JavaScript", async ({
    browser,
  }) => {
    const pair = test.info().testId;
    const visits = await Promise.all(
      VISITS.map(async (visit) => {
        const context = await contextFor(browser, visit, false);
        const page = await context.newPage();
        await page.goto(`${UI_URL}/?pair=${encodeURIComponent(pair)}`);
        const text = await rendered(page);
        const served = {
          name: visit.name,
          text,
          missingDueFragments: visit.dueFragments.filter((fragment) => !(text.due ?? "").includes(fragment)),
          title: await page.title(),
          lang: await page.locator("html").getAttribute("lang"),
          hydrated: await page.locator("html").getAttribute("data-hydrated"),
        };
        await context.close();

        return served;
      })
    );

    expect(visits).toEqual(
      VISITS.map((visit) => ({
        name: visit.name,
        text: expected(visit),
        missingDueFragments: [],
        title: format(visit, TITLE),
        lang: visit.locale,
        hydrated: null,
      }))
    );
  });

  for (const visit of VISITS) {
    // One page, its client bundle held until the server's nodes are read, then each gate in turn:
    // - Unit under test: the client's handoff (decodeProps, the locale's catalog, the app's `formats`, hydrateEffect).
    //   Oracle: the text the server rendered, read before the bundle ran, which must equal IntlMessageFormat's, and
    //   which the hydrated page must keep: the date near midnight in the configured zone, and the named styles a client
    //   without `formats` cannot render.
    // - Unit under test: hydration's adoption of the server's nodes with the client's config. Oracle: DOM identity, the
    //   elements the server sent and the elements on the hydrated page are the same objects, still connected.
    // - Unit under test: a reader re-rendering after a message changes its Model. Oracle: the plural's translation for
    //   each count, by IntlMessageFormat, and the figures, which the re-render must leave as the server rendered them.
    test(`hydrates to the server's text and elements, then re-renders translated, ${visit.name}`, async ({
      browser,
    }) => {
      const context = await contextFor(browser, visit, true);
      const page = await context.newPage();
      const errors = collectErrors(page);
      const { release } = await gotoHeld(page);
      const served = await rendered(page);
      await page.evaluate((selectors) => {
        window.intlE2eServerNodes = selectors.map((selector) => document.querySelector(selector));
      }, MARKED);
      await release();

      await test.step("hydration keeps the server's text, named styles and zone", async () => {
        expect(served).toEqual(expected(visit));
        expect(await rendered(page)).toEqual(served);
      });

      await test.step("hydration adopts the server's elements", async () => {
        const adopted = await page.evaluate(
          (selectors) =>
            selectors.map((selector, index) => {
              const node = window.intlE2eServerNodes?.[index];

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
        await page.locator("#add").click();
        await expect(page.locator("#count")).toHaveText(expected(visit, 1).count);
        await page.locator("#add").click();
        await expect(page.locator("#count")).toHaveText(expected(visit, 2).count);
        expect(await rendered(page)).toEqual(expected(visit, 2));
      });

      expect(errors).toEqual([]);
      await context.close();
    });
  }
});
