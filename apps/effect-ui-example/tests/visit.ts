// What the specs in this directory share to drive the app: a browser context per visitor, with the app's cookies, the
// browser's errors, and the wait for the client to adopt the server's page.
import type { Browser, BrowserContext, BrowserContextOptions, Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";

/** Where the specs' server listens (playwright.config.ts). */
export const ORIGIN = "http://127.0.0.1:3043";

/** The app's cookies, named for the app (src/intl/locale.ts). */
export const COOKIES = {
  locale: "effect-ui-example-locale",
  zone: "effect-ui-example-zone",
  sidebar: "effect-ui-example-sidebar",
} as const;

/**
 * The browser's zone, as playwright.config.ts sets it: Pago Pago (UTC−11), a day behind Oslo for most of each day, so
 * a client that formats in its host's zone shows.
 */
export const BROWSER_ZONE = "Pacific/Pago_Pago";

/** A visitor: their browser's locale and zone, their cookies, and whether their browser runs scripts. */
export type Visitor = {
  /** The browser's locale, which Chromium sends as Accept-Language. */
  readonly browserLocale: string;
  /** The app's cookies, by name. */
  readonly cookies?: Readonly<Record<string, string>>;
  /** Whether the browser runs the client bundle; `false` reads the server's HTML alone. */
  readonly scripts: "on" | "off";
  /** The browser's zone, when not `BROWSER_ZONE`. */
  readonly timezoneId?: string;
  /** The viewport, when not Desktop Chrome's. */
  readonly viewport?: { readonly width: number; readonly height: number };
  /** The browser's User-Agent, when not Chromium's own. */
  readonly userAgent?: string;
};

/**
 * A browser context for `visitor`, with their cookies set on the app's origin.
 *
 * @param browser - The test's browser.
 * @param visitor - Who visits.
 * @returns The context; the test closes it.
 */
export async function contextFor(browser: Browser, visitor: Visitor): Promise<BrowserContext> {
  const options: BrowserContextOptions = {
    locale: visitor.browserLocale,
    timezoneId: visitor.timezoneId ?? BROWSER_ZONE,
    javaScriptEnabled: visitor.scripts === "on",
  };
  if (visitor.viewport !== undefined) {
    options.viewport = visitor.viewport;
  }
  if (visitor.userAgent !== undefined) {
    options.userAgent = visitor.userAgent;
  }
  const context = await browser.newContext(options);
  await context.addCookies(
    Object.entries(visitor.cookies ?? {}).map(([name, value]) => ({ name, value, url: ORIGIN }))
  );

  return context;
}

/**
 * Everything the browser reports as broken: console errors (a hydration mismatch, a missing message) and uncaught
 * exceptions. Listening starts before the page loads. A 404's own status is the browser's console error too, so a test
 * that loads the not-found page leaves it out by its text.
 *
 * @param page - The page to listen on.
 * @returns The errors reported so far, growing as more arrive.
 */
export function collectErrors(page: Page): ReadonlyArray<string> {
  const errors: Array<string> = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(message.text());
    }
  });
  page.on("pageerror", (error) => {
    errors.push(error.message);
  });

  return errors;
}

/**
 * Wait until the client adopted the server's page, as a visitor sees it: the header's command button, which the root's
 * fieldset holds disabled until the client has adopted the page and then enables in one render with every other
 * control (src/app.ts, src/client.ts). A click before then lands on the server's HTML, which no handler serves yet.
 *
 * @param page - The page.
 */
export async function adopted(page: Page): Promise<void> {
  await expect(page.locator('button[aria-keyshortcuts="Meta+K Control+K"]')).toBeEnabled();
}

/**
 * The details a description list gives for a term, as a visitor reads the pair: the `dd` beside the `dt` that says
 * `term`.
 *
 * @param page - The page.
 * @param term - The term's text, in the page's language.
 * @returns The details.
 */
export function detailsOf(page: Page, term: string): Locator {
  return page
    .locator("[data-slot=description-list-item]")
    .filter({ has: page.locator("dt").getByText(term, { exact: true }) })
    .locator("dd");
}

/**
 * The page's moment, the overview header's "Data as of", in the `<time>` that states it: 13:20 on 29 March in Oslo
 * (`AS_OF` in src/data/power-data.ts).
 *
 * @param page - The page.
 * @returns The `<time>`.
 */
export function asOfTime(page: Page): Locator {
  return page.locator('time[datetime="2026-03-29T11:20:00.000Z"]');
}

/** The settings form's two live regions. */
export type SettingsRegions = {
  /** The form's state beside its buttons, a status paragraph: "All changes saved" or the count of fields to fix. */
  readonly state: Locator;
  /** The form's `<output>`: what the latest submission came to, or nothing. */
  readonly answer: Locator;
};

/**
 * The settings form's two live regions: its state beside the buttons ("All changes saved"), and its `<output>`, which
 * says what the latest submission came to.
 *
 * @param page - The page.
 * @returns The two regions.
 */
export function settingsRegions(page: Page): SettingsRegions {
  const form = page.getByRole("form");

  return { state: form.locator('p[role="status"]'), answer: form.locator("output") };
}

/**
 * The page's text: the app's whole text content, the command button's shortcut hint included, which the server renders
 * for the request's platform and the client keeps.
 *
 * @param page - The page.
 * @returns The text, whitespace as the document holds it.
 */
export async function appText(page: Page): Promise<string> {
  return page.locator("#app").evaluate((app) => app.textContent);
}

/**
 * Open `path` with the client bundle held: the server's HTML is parsed and shown, and no script of the app has run
 * until `release`, so what a test reads before it is the server's. It returns once the route holds the bundle's request,
 * the document is parsed to its end, and the app's stylesheet is applied. Navigation waits only for the response, since
 * the held module script delays DOMContentLoaded.
 *
 * @param page - The page, in a context that runs scripts.
 * @param path - The path to open.
 * @returns `release`, which lets the bundle load and waits for the client to adopt the page.
 */
export async function gotoHeld(page: Page, path: string): Promise<{ readonly release: () => Promise<void> }> {
  const { promise: released, resolve } = Promise.withResolvers<void>();
  let held = false;
  await page.route(`${ORIGIN}/client.js`, async (route) => {
    held = true;
    await released;
    await route.continue();
  });
  await page.goto(path, { waitUntil: "commit" });
  await expect.poll(() => held, { message: "the route holds the client bundle's request" }).toBe(true);
  // The state script closes the body: once it is parsed, the whole page is.
  await expect(page.locator("script#state")).toBeAttached();
  // The readiness rules live in the app's stylesheet (src/styles.css): until it is in the CSSOM, what a test reads is
  // the page unstyled, not the server's page.
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const link = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href$="/client.css"]');
          if (link === null) {
            throw new Error("The page links no client.css");
          }
          return link.sheet !== null;
        }),
      { message: "the client's stylesheet is in the CSSOM" }
    )
    .toBe(true);

  return {
    release: async () => {
      resolve();
      await adopted(page);
    },
  };
}
