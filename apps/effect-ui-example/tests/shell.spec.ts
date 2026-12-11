import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { EXPECTED, LOCALES, titleOf } from "./expected-text.ts";
import type { ExpectedText } from "./expected-text.ts";
import { COOKIES, ORIGIN, adopted, appText, collectErrors, contextFor, gotoHeld } from "./visit.ts";

// The frame around every page, as a visitor drives it in the production build: the sidebar, its Sheet on a narrow
// screen, the command menu, the account menu, and client navigation between the pages. Oracle: each locale's names,
// written out by hand in expected-text.ts, and what the browser reports about the document: its URL, its title, its
// history, the focused element, and whether it loaded again.

declare global {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- only an interface merges into the DOM's Window
  interface Window {
    /** A mark a spec sets on the document, which a full load would drop. */
    effectUiExampleMark?: true;
  }
}

// Unit under test: client navigation through effect/ui's browser Router (a sidebar link's click, the history entry it
// pushes, Back). Oracle: the browser's own record: the URL and history entry, the title the new page sets, the mark on
// the window, which a full page load would drop, and the new page's heading as the focused element, where a navigation
// that keeps focus on the link it left leaves the next Tab in the sidebar.
test("navigates between the pages in the browser, with history, titles and focus", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.nb;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto("/");
  await adopted(page);
  await page.evaluate(() => {
    window.effectUiExampleMark = true;
  });

  await page.locator("[data-slot=sidebar]").getByRole("link", { name: text.invoices }).click();

  await expect(page).toHaveURL(`${ORIGIN}/invoices`);
  await expect(page).toHaveTitle(titleOf(text, text.invoices));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.invoices);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  await expect(page.locator("[data-slot=sidebar] [aria-current=page]")).toHaveText(text.invoices);
  expect(await page.evaluate(() => window.effectUiExampleMark)).toBe(true);

  await page.goBack();

  await expect(page).toHaveURL(`${ORIGIN}/`);
  await expect(page).toHaveTitle(titleOf(text, text.overview));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.overview);
  expect(await page.evaluate(() => window.effectUiExampleMark)).toBe(true);
  expect(errors).toEqual([]);
  await context.close();
});

// Unit under test: the shell's navigation reset (its `Navigated`, on every navigation, the browser's Back and Forward
// included) and the page's scroll container keyed by the page. Oracle: the browser's own record after each navigation:
// no dialog or menu in the accessibility tree, the new page's heading as the focused element, and the scroll
// container's `scrollTop`, 0 for a page that opens at its top; and the desktop rail's `data-state`, which the reset
// leaves as the visitor set it.
test("closes the page's menus, opens at the top and focuses the heading on every navigation", async ({
  browser,
}) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto("/");
  await adopted(page);
  const sidebar = page.locator("[data-slot=sidebar]");
  const content = page.locator("#app-content");
  const heading = page.getByRole("heading", { level: 1 });

  await test.step("Back closes the command menu and focuses the page's heading", async () => {
    await sidebar.getByRole("link", { name: text.invoices }).click();
    await expect(heading).toHaveText(text.invoices);
    await page.getByRole("button", { name: text.search, exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();

    await page.goBack();

    await expect(page).toHaveURL(`${ORIGIN}/`);
    await expect(heading).toHaveText(text.overview);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(heading).toBeFocused();
  });

  await test.step("Forward closes the account menu", async () => {
    await page.getByRole("button", { name: text.accountMenu }).click();
    await expect(page.getByRole("menu")).toBeVisible();

    await page.goForward();

    await expect(heading).toHaveText(text.invoices);
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(heading).toBeFocused();
  });

  await test.step("a page scrolled down opens the next at its top, by a link and by Back", async () => {
    await content.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect(await content.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await sidebar.getByRole("link", { name: text.meteringPoints }).click();
    await expect(heading).toHaveText(text.meteringPoints);
    expect(await content.evaluate((element) => element.scrollTop)).toBe(0);

    await content.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect(await content.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await page.goBack();
    await expect(heading).toHaveText(text.invoices);
    expect(await content.evaluate((element) => element.scrollTop)).toBe(0);
  });

  await test.step("the desktop rail stays as the visitor left it", async () => {
    await page.getByRole("button", { name: text.toggleSidebar }).click();
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");
    await page.goBack();
    await expect(heading).toHaveText(text.overview);
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");
  });

  expect(errors).toEqual([]);
  await context.close();
});

// Unit under test: the command button's shortcut hint, whose platform the server reads from the request's User-Agent
// (platformOf) and passes in the root's props. Oracle: the modifier each platform's own convention names, ⌘ on macOS
// and Ctrl on Windows, in the server's HTML before any script runs and on the hydrated page alike.
for (const { platform, userAgent, modifier } of [
  {
    platform: "macOS",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    modifier: "⌘",
  },
  {
    platform: "Windows",
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    modifier: "Ctrl",
  },
]) {
  test(`names ${modifier} in the shortcut hint on ${platform}, before and after hydration`, async ({
    browser,
  }) => {
    const context = await contextFor(browser, { browserLocale: "en-US", scripts: "on", userAgent });
    const page = await context.newPage();
    const errors = collectErrors(page);
    const hint = page.locator("[data-slot=command-trigger] [data-slot=kbd-group]");
    const { release } = await gotoHeld(page, "/");
    await expect(hint).toHaveText(`${modifier}K`);
    const served = await appText(page);

    await release();

    await expect(hint).toHaveText(`${modifier}K`);
    expect(await appText(page)).toBe(served);
    expect(errors).toEqual([]);
    await context.close();
  });
}

// Unit under test: the sidebar's collapse and the app's cookie that remembers it (RememberSidebar in app-shell.ts,
// read by the server on the next request). Oracle: the cookie's value, and the next page as the server renders it, with
// scripts off, so no client state carries over: Fuse's sidebar says `collapsed` in its `data-state`.
test("collapses the sidebar and keeps it collapsed on the next load", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  await page.goto("/");
  await adopted(page);
  await expect(page.locator("[data-slot=sidebar]")).toHaveAttribute("data-state", "expanded");

  await page.getByRole("button", { name: text.toggleSidebar }).click();

  await expect(page.locator("[data-slot=sidebar]")).toHaveAttribute("data-state", "collapsed");
  const cookies = await context.cookies(ORIGIN);
  expect(cookies.find(({ name }) => name === COOKIES.sidebar)?.value).toBe("false");

  const served = await contextFor(browser, {
    browserLocale: text.browserLocale,
    cookies: { [COOKIES.sidebar]: "false" },
    scripts: "off",
  });
  const servedPage = await served.newPage();
  await servedPage.goto("/invoices");

  await expect(servedPage.locator("[data-slot=sidebar]")).toHaveAttribute("data-state", "collapsed");
  await served.close();
  await context.close();
});

// Unit under test: the app's one readiness source: the root's `ready` prop, false from the server and through
// hydration, set once `root.adopted` completes (client.ts), and the disabled fieldset around the app that reads it
// (app.ts). Oracle: HTML's disabled fieldset, which disables every button, input and select inside it, while links stay
// usable: with the client bundle held, each kind of control a visitor reaches on the invoices page (the shell's
// toggles and menu triggers, the page's filter and invoice buttons, Fuse's sorting and pagination) is disabled, and a
// link still navigates; once the client runs, every one of them is enabled.
const CONTROLS = [
  "[data-slot=sidebar-trigger]",
  "[data-slot=sidebar-rail]",
  "[data-slot=dropdown-menu-trigger]",
  'button[aria-keyshortcuts="Meta+K Control+K"]',
  "[data-slot=toggle-group-item]",
  "[data-slot=data-table-sort-button]",
  "[data-slot=table] tbody button",
  "[data-slot=select-trigger]",
  // Fuse's pagination, named in its English dictionary.
  'button[aria-label="Go to next page"]',
] as const;

test("disables every control until the client runs, and enables them once it does", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const { release } = await gotoHeld(page, "/invoices");

  await Promise.all(CONTROLS.map((control) => expect(page.locator(control).first(), control).toBeDisabled()));

  await release();
  await Promise.all(CONTROLS.map((control) => expect(page.locator(control).first(), control).toBeEnabled()));
  await context.close();
});

test("follows a link before the client runs", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  await gotoHeld(page, "/invoices");

  await page.locator("[data-slot=sidebar]").getByRole("link", { name: text.meteringPoints }).click();

  await expect(page).toHaveURL(`${ORIGIN}/metering-points`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.meteringPoints);
  await context.close();
});

// Unit under test: the charts' keyboard entry points, Fuse's focusable `role="option"` in each chart's surface and the
// scroll container of each chart's data table, which Chromium makes a tab stop, neither of which the disabled fieldset
// disables, before and after the client runs (the stylesheet's rules on a disabled fieldset's charts, src/styles.css).
// Oracle: HTML's sequential focus navigation, which passes over an element that is not visible and over a box that
// does not scroll, and the readiness contract above, which holds every control until the client runs: with the bundle
// held, Tab from the overview's invoice run link, the last link before the three charts, leaves the link and lands in
// none of them, where a stop in any chart would hold it; once the client runs, the same Tab lands on the daily chart's
// first point, March 1, as Fuse names it in English.
test("keeps Tab off the charts' points until the client runs, and on them once it does", async ({
  browser,
}) => {
  const context = await contextFor(browser, { browserLocale: EXPECTED.en.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const { release } = await gotoHeld(page, "/");
  // The invoice run's link, "Open" in English (src/components/invoice-run-summary.ts).
  const open = page.locator("#app-content").getByRole("link", { name: "Open", exact: true });

  await open.focus();
  await page.keyboard.press("Tab");
  await expect(open).not.toBeFocused();
  const outsideCharts = await page.evaluate(
    () => document.activeElement?.closest('[data-slot="chart"]') === null
  );
  expect(outsideCharts).toBe(true);

  await release();
  await open.focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("option", { name: /^March 1:/u })).toBeFocused();
  await context.close();
});

// Unit under test: when the browser Router takes over the links (src/client.ts installs it in the hydration layer,
// once the locale's catalog is in hand). Oracle: HTML's own link, which the browser follows with a document request:
// with the catalog's chunk held, and with it failed, a sidebar link still asks the server for the page it names and
// shows it. A Router installed before the catalog took the click, changed the URL and left the old page, or the
// click dead.
for (const chunk of ["held", "failed"] as const) {
  test(`follows a link as a document navigation while the catalog's chunk is ${chunk}`, async ({
    browser,
  }) => {
    const text: ExpectedText = EXPECTED.en;
    const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
    const page = await context.newPage();
    let asked = false;
    // The catalogs are the bundle's only chunks (vite.config.ts names them `assets/[name]-[hash].js`).
    await page.route(`${ORIGIN}/assets/*.js`, async (route) => {
      asked = true;
      // A held chunk is a request never answered: a promise nothing resolves.
      await (chunk === "failed" ? route.abort() : Promise.withResolvers<void>().promise);
    });
    await page.goto("/invoices");
    await expect.poll(() => asked, { message: "the client asks for the catalog's chunk" }).toBe(true);

    const [document] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().resourceType() === "document" && response.url() === `${ORIGIN}/metering-points`
      ),
      page.locator("[data-slot=sidebar]").getByRole("link", { name: text.meteringPoints }).click(),
    ]);

    expect(document.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.meteringPoints);
    await context.close();
  });
}

// Back through history until the page at `path` shows, as a visitor presses Back until they are there, at most three
// times: the URL changes as the entry pops, before the page renders.
async function backTo(page: Page, path: string, left = 3): Promise<void> {
  await page.goBack();
  if (left > 1 && new URL(page.url()).pathname !== path) {
    await backTo(page, path, left - 1);
  }
}

// Unit under test: the skip link after hydration (SkippedToContent in src/components/app-shell.ts), which moves focus
// into the page's content with no history entry. Oracles: WCAG 2.4.1's bypass, so the next Tab lands inside the
// page's content, past the sidebar and the header; and the history the Router keeps, so what each page restores on Back
// is what the visitor left there, the invoices' filter and page and the settings' draft, stated as the filter specs
// state them. A browser fragment entry the Router does not know would make the next push overwrite the saved state of
// the page before it, and Back would show the invoices as All on page 1 and the form's opening name.
test("moves focus into the page's content with the skip link after hydration, and keeps history whole", async ({
  browser,
}) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto("/");
  await adopted(page);
  const sidebar = page.locator("[data-slot=sidebar]");
  const heading = page.getByRole("heading", { level: 1 });
  const skip = page.getByRole("link", { name: text.skipToContent });

  await test.step("Tab, Enter and Tab land inside the content", async () => {
    await page.keyboard.press("Tab");
    await expect(skip).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");

    const inContent = await page.evaluate(() => {
      const content = document.querySelector("#app-content");
      const focused = document.activeElement;

      return content !== null && focused !== null && focused !== content && content.contains(focused);
    });
    expect(inContent).toBe(true);
  });

  await test.step("Back after a skip brings the invoices back as left", async () => {
    const status = page.locator("[data-slot=data-table-page-status]");
    const paid = page.getByRole("group", { name: "Show invoices" }).getByRole("button", { name: /^Paid/u });
    await sidebar.getByRole("link", { name: text.invoices }).click();
    await expect(heading).toHaveText(text.invoices);
    await paid.click();
    await page.getByRole("button", { name: "Go to next page" }).click();
    await expect(status).toHaveText("Page 2 of 2");
    await sidebar.getByRole("link", { name: text.meteringPoints }).click();
    await expect(heading).toHaveText(text.meteringPoints);
    await skip.focus();
    await page.keyboard.press("Enter");
    await sidebar.getByRole("link", { name: text.settings }).click();
    await expect(heading).toHaveText(text.settings);

    await backTo(page, "/invoices");

    await expect(heading).toHaveText(text.invoices);
    await expect(paid).toHaveAttribute("aria-pressed", "true");
    await expect(status).toHaveText("Page 2 of 2");
  });

  await test.step("Back after a skip brings the settings' unsaved draft back", async () => {
    const name = page.locator("input[name=name]");
    await sidebar.getByRole("link", { name: text.settings }).click();
    await expect(heading).toHaveText(text.settings);
    await name.fill("Kari Nordmann");
    await sidebar.getByRole("link", { name: text.meteringPoints }).click();
    await expect(heading).toHaveText(text.meteringPoints);
    await skip.focus();
    await page.keyboard.press("Enter");
    await sidebar.getByRole("link", { name: text.overview }).click();
    await expect(heading).toHaveText(text.overview);

    await backTo(page, "/settings");

    await expect(heading).toHaveText(text.settings);
    await expect(name).toHaveValue("Kari Nordmann");
  });

  expect(errors).toEqual([]);
  await context.close();
});

// Unit under test: the skip link before the client runs (its `href` in src/components/app-shell.ts), which the
// browser follows as a fragment link. Oracle: HTML's fragment navigation to a focusable target, which adds
// `#app-content` to the URL and moves focus to the content (`tabindex="-1"`), with the bundle held so no handler runs.
test("follows the skip link as a fragment before the client runs", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  await gotoHeld(page, "/invoices");
  const skip = page.getByRole("link", { name: text.skipToContent });

  await page.keyboard.press("Tab");
  await expect(skip).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(`${ORIGIN}/invoices#app-content`);
  await expect(page.locator("#app-content")).toBeFocused();
  await context.close();
});

// Unit under test: the narrow screen's page links (the shell's `nav` under the header in src/components/app-shell.ts),
// shown while the root's fieldset is disabled. Oracle: the sidebar's pages, all four, named in the visitor's language,
// as plain links the browser follows with a document request, at 390 px, where Fuse hides the rail and the Sheet's
// button waits for the client: with the bundle held, the visitor still reaches Settings; with JavaScript off, too; and
// once the client runs, the links give way to the Sheet's button.
for (const scripts of ["held", "off"] as const) {
  test(`reaches every page on a narrow screen before the client runs, scripts ${scripts}`, async ({
    browser,
  }) => {
    const text: ExpectedText = EXPECTED.nb;
    const context = await contextFor(browser, {
      browserLocale: text.browserLocale,
      scripts: scripts === "off" ? "off" : "on",
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    if (scripts === "held") {
      await gotoHeld(page, "/invoices");
    } else {
      await page.goto("/invoices");
    }
    const pages = page.getByRole("navigation", { name: text.pages });

    await expect(pages).toBeVisible();
    await expect(pages.getByRole("link")).toHaveText([
      text.overview,
      text.meteringPoints,
      text.invoices,
      text.settings,
    ]);
    const [document] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().resourceType() === "document" && response.url() === `${ORIGIN}/settings`
      ),
      pages.getByRole("link", { name: text.settings }).click(),
    ]);

    expect(document.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.settings);
    await context.close();
  });
}

// Unit under test: the same links once the client runs. Oracle: Fuse's own narrow navigation, the Sheet behind the
// header's button, which the visitor now has; the links are no longer shown.
test("gives the narrow screen's page links way to the sidebar's Sheet once the client runs", async ({
  browser,
}) => {
  const text: ExpectedText = EXPECTED.nb;
  const context = await contextFor(browser, {
    browserLocale: text.browserLocale,
    scripts: "on",
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  await page.goto("/invoices");
  await adopted(page);

  await expect(page.getByRole("navigation", { name: text.pages })).toBeHidden();
  await expect(page.getByRole("button", { name: text.toggleSidebar })).toBeEnabled();
  await context.close();
});

// Unit under test: the same links through adoption, shown while one holds focus (the nav's `focus-within` in
// src/components/app-shell.ts). Oracle: HTML's focus fixup, which moves focus to the body when the focused element
// stops being rendered, so a visitor who focused a link while the bundle loads would press Enter on nothing: the link
// keeps focus once the client runs, Enter follows it to the invoices, whose heading takes focus, and the links then
// give way to the Sheet's button.
test("keeps focus on a narrow screen's page link once the client runs, and follows it on Enter", async ({
  browser,
}) => {
  const text: ExpectedText = EXPECTED.nb;
  const context = await contextFor(browser, {
    browserLocale: text.browserLocale,
    scripts: "on",
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  const { release } = await gotoHeld(page, "/");
  const pages = page.getByRole("navigation", { name: text.pages });
  const invoices = pages.getByRole("link", { name: text.invoices });

  await invoices.focus();
  await release();
  await expect(invoices).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(`${ORIGIN}/invoices`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.invoices);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  await expect(pages).toBeHidden();
  await context.close();
});

// Unit under test: the same links once the client runs while one holds focus, laid over the content under the header
// (the nav's `group-enabled/ready` classes in src/components/app-shell.ts). Oracle: a click, which selects what it
// lands on only when its press and its release hit the same control: the press on Paid takes focus from the link, so
// the links hide, and a nav in the content's flow would move Paid from under the pointer before the release; laid over
// the content, its hiding leaves Paid where the visitor pressed it, so the invoices show Paid, as the filter specs
// state it.
test("keeps a control under the pointer when a narrow screen's focused page link hides", async ({
  browser,
}) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, {
    browserLocale: text.browserLocale,
    scripts: "on",
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  const { release } = await gotoHeld(page, "/invoices");
  const pages = page.getByRole("navigation", { name: text.pages });
  const paid = page.getByRole("group", { name: "Show invoices" }).getByRole("button", { name: /^Paid/u });

  await pages.getByRole("link", { name: text.overview }).focus();
  await release();
  await paid.click();

  await expect(paid).toHaveAttribute("aria-pressed", "true");
  await expect(pages).toBeHidden();
  await context.close();
});

// Unit under test: where a page opens on a narrow screen: the page's content, keyed by the route, is the one scroll
// container at every width, so a page a navigation shows mounts afresh at its top, Back included. Oracle: the browser's
// record after each navigation: the new page's heading focused and inside the viewport, which a page restored at the
// position the visitor left it shows off screen, and no scroll in the document or the content.
test("opens each page at its top with its heading in view on a narrow screen, Back included", async ({
  browser,
}) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, {
    browserLocale: text.browserLocale,
    scripts: "on",
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  await page.goto("/");
  await adopted(page);
  const heading = page.getByRole("heading", { level: 1 });
  const scrolled = () =>
    page.evaluate(() => ({
      document: window.scrollY,
      content: document.querySelector("#app-content")?.scrollTop,
    }));

  // The visitor scrolls the overview down 500 pixels, past its heading, wherever the page scrolls.
  await page.mouse.move(195, 600);
  await page.mouse.wheel(0, 500);
  await expect(heading).not.toBeInViewport();

  await page.getByRole("button", { name: text.toggleSidebar }).click();
  await page.getByRole("dialog").getByRole("link", { name: text.invoices }).click();
  await expect(heading).toHaveText(text.invoices);
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  expect(await scrolled()).toEqual({ document: 0, content: 0 });

  await page.goBack();
  await expect(heading).toHaveText(text.overview);
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  expect(await scrolled()).toEqual({ document: 0, content: 0 });
  await context.close();
});

// Unit under test: the sidebar on a narrow screen, a Sheet that the header's toggle opens and every navigation closes
// (the shell's navigation reset), a link's inside it and Back alike. Oracle: the dialog's presence in the accessibility
// tree, and the URL the navigation led to: a Sheet left open would cover the page it opened.
test("opens the sidebar as a Sheet on a narrow screen and closes it on navigation", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.sv;
  const context = await contextFor(browser, {
    browserLocale: text.browserLocale,
    scripts: "on",
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  await page.goto("/");
  await adopted(page);

  await page.getByRole("button", { name: text.toggleSidebar }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible();
  await sheet.getByRole("link", { name: text.meteringPoints }).click();

  await expect(page).toHaveURL(`${ORIGIN}/metering-points`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.meteringPoints);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Back with the Sheet open: no link inside it was followed, so only the shell's reset closes it.
  await page.getByRole("button", { name: text.toggleSidebar }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.goBack();

  await expect(page).toHaveURL(`${ORIGIN}/`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.overview);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await context.close();
});

for (const locale of LOCALES) {
  const text: ExpectedText = EXPECTED[locale];

  // Unit under test: the command menu (Fuse's Command in a dialog, its button and Ctrl+K, the pages in the visitor's
  // language, the pick that pushes a route). Oracle: the locale's page names from expected-text.ts, the empty state's
  // text for a query no page matches, and the URL, title and focused heading of the page a pick leads to.
  test(`finds and opens a page from the command menu in ${locale}`, async ({ browser }) => {
    const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.goto("/");
    await adopted(page);

    await test.step("the button opens it, listing the pages", async () => {
      await page.getByRole("button", { name: text.search, exact: true }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("group", { name: text.pages })).toBeVisible();
      await expect(dialog.getByRole("option")).toHaveText([
        text.overview,
        text.meteringPoints,
        text.invoices,
        text.settings,
      ]);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });

    await test.step("Ctrl+K opens it, a query filters it, Enter goes", async () => {
      await page.keyboard.press("Control+k");
      const dialog = page.getByRole("dialog");
      const input = dialog.getByRole("combobox");
      await expect(input).toBeFocused();
      await input.fill("zzzz");
      await expect(dialog).toContainText(text.noMatch);
      await input.fill(text.settings);
      await expect(dialog.getByRole("option")).toHaveText([text.settings]);
      await page.keyboard.press("Enter");

      await expect(page).toHaveURL(`${ORIGIN}/settings`);
      await expect(page).toHaveTitle(titleOf(text, text.settings));
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    });

    expect(errors).toEqual([]);
    await context.close();
  });

  // Unit under test: the account menu (Fuse's DropdownMenu, its trigger named for the user in the visitor's language,
  // its Settings entry, a link the Router follows). Oracle: the trigger's name and the entry's from expected-text.ts,
  // and the URL and heading of the page the entry leads to, with the menu closed.
  test(`opens Settings from the account menu in ${locale}`, async ({ browser }) => {
    const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
    const page = await context.newPage();
    await page.goto("/invoices");
    await adopted(page);

    await page.getByRole("button", { name: text.accountMenu }).click();
    await page.getByRole("menuitem", { name: text.settings }).click();

    await expect(page).toHaveURL(`${ORIGIN}/settings`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.settings);
    await expect(page.getByRole("menu")).toHaveCount(0);
    await context.close();
  });

  // Unit under test: the account menu by keyboard (Fuse's DropdownMenu, which moves focus to the item it highlights by
  // the item's own id). Oracle: the WAI-ARIA menu button pattern: Enter or ArrowDown on the button opens the menu with
  // its first item focused, and Enter on a focused item activates it; here the link to Settings.
  test(`reaches Settings in the account menu by keyboard in ${locale}`, async ({ browser }) => {
    const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
    const page = await context.newPage();
    await page.goto("/invoices");
    await adopted(page);

    await page.getByRole("button", { name: text.accountMenu }).focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: text.settings })).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(`${ORIGIN}/settings`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.settings);
    await expect(page.getByRole("menu")).toHaveCount(0);
    await context.close();
  });
}
