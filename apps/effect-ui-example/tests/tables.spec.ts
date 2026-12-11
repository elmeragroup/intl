import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { EXPECTED, LOCALES } from "./expected-text.ts";
import type { ExpectedText } from "./expected-text.ts";
import { COOKIES, adopted, collectErrors, contextFor, detailsOf } from "./visit.ts";

// The two DataTable pages as a visitor drives them in the production build: the invoices with one invoice's Sheet, and
// the metering points with their search and the count it changes. Oracle: each locale's text, written out by hand in
// expected-text.ts.

// The metering points' count and their year's use: the page's status paragraph (Fuse's page status is a span).
const pointsCount = (page: Page) => page.getByRole("status").and(page.locator("p"));

// The first invoice, by its number.
const FIRST_INVOICE = "INV-2602-0001";

// The first metering point's GSRN, which only it carries (src/data/metering-points.ts).
const GSRN = "707057510035582595";

for (const locale of LOCALES) {
  const text: ExpectedText = EXPECTED[locale];

  // Unit under test: the invoice's Sheet, which the browser renders from the Model's opened number with the request's
  // config (src/components/invoice-detail.ts). Oracle: the Sheet's sentence from expected-text.ts, its amount in the
  // locale's money and its due date in Oslo, the default zone, from a browser in Pago Pago, where the date is a day
  // earlier; and Fuse's own pagination text, which reads the locale Fuse's LocaleProvider hands the page.
  test(`opens an invoice's Sheet in ${locale}`, async ({ browser }) => {
    const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.goto("/invoices");
    await adopted(page);
    await expect(detailsOf(page, text.terms.billingPeriod)).toHaveText(text.period);
    await expect(detailsOf(page, text.terms.invoiced)).toHaveText(text.invoicedCount);
    await expect(page.locator("[data-slot=data-table-pagination]")).toContainText(text.fusePage);

    await page.getByRole("button", { name: FIRST_INVOICE }).click();

    const sheet = page.getByRole("dialog");
    await expect(sheet).toContainText(text.invoiceSheet.oslo);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(errors).toEqual([]);
    await context.close();
  });

  // Unit under test: the metering points' count, an ICU plural over the rows the search and filters leave, which
  // re-renders as they change (src/components/metering-points-table.ts). Oracle: the locale's plural from
  // expected-text.ts for the whole list and for one point, which the first point's GSRN, carried by no other point,
  // leaves; and that point's yearly consumption beside the count.
  test(`counts the metering points a search leaves in ${locale}`, async ({ browser }) => {
    const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.goto("/metering-points");
    await adopted(page);
    await expect(pointsCount(page)).toContainText(text.pointsCount);
    const search = page.getByRole("searchbox");
    // The search takes input only once the page has hydrated: what the visitor typed before would be lost.
    await expect(search).toBeEnabled();

    await search.fill(GSRN);

    await expect(pointsCount(page)).toContainText(text.oneOfPoints);
    await expect(pointsCount(page)).toContainText(text.annual);

    await search.fill("");

    await expect(pointsCount(page)).toContainText(text.pointsCount);
    expect(errors).toEqual([]);
    await context.close();
  });
}

// Unit under test: the metering points' row set (MeteringPointsTable's one derivation of the rows the search and the
// applied filters keep, and the transition that sends the table to its first page), through Fuse's own filter bar.
// Oracle: the data's status cycle, stated in src/data/metering-points.ts, 9 of every 12 points active, so 360 of 480;
// the Bokmål plural for that count, the translation of "{count} metering points of {total}" in nb.po; Fuse's Bokmål
// page status, 15 pages of 25; and each row's status badge, the Bokmål "Aktiv".
test("applies Fuse's status filter to the count and the rows, from the first page", async ({ browser }) => {
  const context = await contextFor(browser, { browserLocale: EXPECTED.nb.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto("/metering-points");
  await adopted(page);
  const status = page.locator("[data-slot=data-table-page-status]");
  await page.getByRole("button", { name: "Gå til neste side" }).click();
  await expect(status).toHaveText("Side 2 av 20");

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Status" }).click();
  await page.getByRole("menuitemcheckbox", { name: /^Aktiv/u }).click();

  await expect(pointsCount(page)).toContainText("360 målepunkter av 480");
  await expect(status).toHaveText("Side 1 av 15");
  const states = page.locator("tbody tr td:nth-child(4)");
  await expect(states).toHaveCount(25);
  await expect(states).toHaveText(Array.from({ length: 25 }, () => "Aktiv"));
  expect(errors).toEqual([]);
  await context.close();
});

// Unit under test: the invoices' status filter (Showed in src/components/invoices-table.ts): a new row set, whose table starts at
// its first page in the same update, under a run summary that stays the whole run's. Oracle: the run's own figures,
// 72 invoices of which 48 are paid (src/data/billing.ts's seeded run, as expected-text.ts states its summary), so
// three pages of 25 for all and two for Paid; Fuse's page status in English; and each row's status badge.
test("shows the first page of the invoices a status filter leaves, under the whole run's summary", async ({
  browser,
}) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto("/invoices");
  await adopted(page);
  const status = page.locator("[data-slot=data-table-page-status]");
  await page.getByRole("button", { name: "Go to last page" }).click();
  await expect(status).toHaveText("Page 3 of 3");

  await page.getByRole("group", { name: "Show invoices" }).getByRole("button", { name: /^Paid/u }).click();

  await expect(status).toHaveText("Page 1 of 2");
  const states = page.locator("tbody tr td:nth-child(3)");
  await expect(states).toHaveCount(25);
  await expect(states).toHaveText(Array.from({ length: 25 }, () => "Paid"));
  await expect(detailsOf(page, text.terms.invoiced)).toHaveText(text.invoicedCount);
  expect(errors).toEqual([]);
  await context.close();
});

// Unit under test: the Sheet's rendering in the browser, which formats the due date with the request's zone from the
// config, not the browser's or Oslo's. Oracle: the first invoice's due date in Pago Pago, the zone cookie's, 19 March,
// from a browser in UTC, where it is 20 March, as in Oslo.
test("dates the invoice's Sheet in the zone cookie's zone", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, {
    browserLocale: text.browserLocale,
    cookies: { [COOKIES.zone]: "Pacific/Pago_Pago" },
    scripts: "on",
    timezoneId: "UTC",
  });
  const page = await context.newPage();
  await page.goto("/invoices");
  await adopted(page);

  await page.getByRole("button", { name: FIRST_INVOICE }).click();

  await expect(page.getByRole("dialog")).toContainText(text.invoiceSheet.pagoPago);
  await context.close();
});

// Unit under test: the Sheet's place in the page, which only the browser renders: a visitor without scripts reads the
// table, with no dialog and none of its sentence in the server's HTML. Oracle: the accessibility tree and the page's
// text, with scripts off.
test("leaves the invoice's Sheet out of the server's page", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "off" });
  const page = await context.newPage();
  await page.goto("/invoices");

  await expect(page.getByRole("button", { name: FIRST_INVOICE })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText(text.invoiceSheet.oslo)).toHaveCount(0);
  await context.close();
});

// Unit under test: InvoicesTable's restore (src/components/invoices-table.ts), what Back and Forward bring back to the
// invoices. Oracle: what the visitor chose before leaving, stated as the filter test above states it, Paid on the second
// of its two pages; and the router's contract for a page that history brings back, its heading focused, with no
// overlay over it: the Sheet the visitor left open restores closed, so nothing takes the focus from the heading.
test("restores the invoices without the Sheet, Back then Forward", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.en;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto("/");
  await adopted(page);
  const heading = page.getByRole("heading", { level: 1 });
  const status = page.locator("[data-slot=data-table-page-status]");
  const paid = page.getByRole("group", { name: "Show invoices" }).getByRole("button", { name: /^Paid/u });
  await page.locator("[data-slot=sidebar]").getByRole("link", { name: text.invoices }).click();
  await expect(heading).toHaveText(text.invoices);
  await paid.click();
  await page.getByRole("button", { name: "Go to next page" }).click();
  await expect(status).toHaveText("Page 2 of 2");
  await page.locator("tbody tr").first().getByRole("button").click();
  await expect(page.getByRole("dialog")).toBeVisible();

  await page.goBack();

  await expect(heading).toHaveText(text.overview);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.goForward();

  await expect(heading).toHaveText(text.invoices);
  await expect(heading).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(paid).toHaveAttribute("aria-pressed", "true");
  await expect(status).toHaveText("Page 2 of 2");
  expect(errors).toEqual([]);
  await context.close();
});

// Unit under test: MeteringPointsTable's restore (src/components/metering-points-table.ts), what Back and Forward bring
// back to the metering points. Oracle: what the visitor chose before leaving, the search they typed, the Status filter
// they applied and its count, stated as the filter test above states it, and the second of its 15 pages; and the
// router's contract for a page that history brings back, its heading focused with no overlay over it: the Status
// editor the visitor left open restores closed. The search is 7070575, the prefix every point's GSRN starts with
// (src/data/metering-points.ts), so it keeps every point and the filter's count is the one stated.
test("restores the metering points without the filter's editor, Back then Forward", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.nb;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto("/");
  await adopted(page);
  const heading = page.getByRole("heading", { level: 1 });
  const status = page.locator("[data-slot=data-table-page-status]");
  const search = page.getByRole("searchbox");
  await page.locator("[data-slot=sidebar]").getByRole("link", { name: text.meteringPoints }).click();
  await expect(heading).toHaveText(text.meteringPoints);
  await search.fill("7070575");
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Status" }).click();
  await page.getByRole("menuitemcheckbox", { name: /^Aktiv/u }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Gå til neste side" }).click();
  await expect(status).toHaveText("Side 2 av 15");
  await page.getByRole("group", { name: "Filter for Status" }).getByRole("button", { name: "Aktiv" }).click();
  await expect(page.getByRole("dialog").getByRole("option", { name: "Aktiv" })).toBeVisible();

  await page.goBack();

  await expect(heading).toHaveText(text.overview);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.goForward();

  await expect(heading).toHaveText(text.meteringPoints);
  await expect(heading).toBeFocused();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(search).toHaveValue("7070575");
  await expect(pointsCount(page)).toContainText("360 målepunkter av 480");
  await expect(status).toHaveText("Side 2 av 15");
  expect(errors).toEqual([]);
  await context.close();
});
