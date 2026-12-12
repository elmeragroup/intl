import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";
import { request as httpRequest } from "node:http";

import { EXPECTED, LOCALES } from "./expected-text.ts";
import type { ExpectedText, Locale } from "./expected-text.ts";
import { COOKIES, ORIGIN, adopted, collectErrors, contextFor, settingsRegions } from "./visit.ts";

// The settings page and its API as a visitor and a client get them, in the production build: the form's validation,
// its save, what Back brings back, `POST /api/settings` over HTTP, and the language switch. Oracle: each locale's text,
// written out by hand in expected-text.ts, the requests the browser sends, and HTTP's own rules for the API's statuses
// and caching. The API's handling of each malformed body shape is test/settings-api.test.ts's.

// The settings the page opens with, as the form posts them (src/data/settings.ts, `draftOf(INITIAL_SETTINGS)`).
const OPENING_DRAFT = {
  name: "Ingrid Haugen",
  email: "ingrid.haugen@example.com",
  defaultContract: "spot",
  paymentTerms: 14,
  alertsOn: true,
  threshold: "150",
  weeklyReport: false,
};

// The settings the opening draft saves as, parsed, as the API sends them back.
const OPENING_SETTINGS = {
  name: "Ingrid Haugen",
  email: "ingrid.haugen@example.com",
  defaultContract: "spot",
  paymentTerms: 14,
  alerts: { _tag: "Above", ore: 150 },
  weeklyReport: false,
};

// The API's body limit (SETTINGS_BODY_LIMIT in src/settings-api.ts), restated: 16 KiB.
const BODY_LIMIT = 16 * 1024;

/** A save the test holds at the route: the bodies the browser posted, and `release`, which lets the held one through. */
type HeldSaves = {
  readonly bodies: ReadonlyArray<unknown>;
  readonly release: () => void;
};

// Hold the first save at the route until `release`, and let every later one through; record each one's body, as the
// browser sent it.
async function holdFirstSave(page: Page): Promise<HeldSaves> {
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const bodies: Array<unknown> = [];
  await page.route(`${ORIGIN}/api/settings`, async (route: Route) => {
    bodies.push(route.request().postDataJSON());
    if (bodies.length === 1) {
      await released;
    }
    await route.continue().catch(() => undefined);
  });

  return { bodies, release };
}

for (const locale of LOCALES) {
  const text: ExpectedText = EXPECTED[locale];

  // Unit under test: the settings form's validation and save (parseSettings on the draft, the errors shown only once
  // Save was pressed and only while a field is wrong, focus on the first wrong field, SaveSettings posting the draft,
  // the button disabled while it is in flight) and the API's answer in the visitor's language. Oracle: the locale's
  // messages from expected-text.ts; the focused element; the requests the browser sent, which the route records, none
  // for a draft that does not parse, and the edited fields in the one it holds; and the inputs' values after the reply.
  test(`checks the fields and saves the settings in ${locale}`, async ({ browser }) => {
    const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
    const page = await context.newPage();
    const errors = collectErrors(page);
    const saves = await holdFirstSave(page);
    await page.goto("/settings");
    await adopted(page);
    const name = page.locator("input[name=name]");
    const email = page.locator("input[name=email]");
    const threshold = page.locator("input[name=threshold]");
    const fieldErrors = page.locator("[data-slot=field-error]");
    const save = page.getByRole("button", { name: text.save });
    await expect(name).toBeEnabled();
    await expect(settingsRegions(page).state).toHaveText(text.unchanged);

    await test.step("a wrong field says nothing until Save", async () => {
      await name.fill("");
      await email.fill("ingrid");
      await expect(settingsRegions(page).state).toHaveText(text.unsaved);
      await expect(fieldErrors).toHaveCount(0);
    });

    await test.step("Save shows each wrong field's message and focuses the first", async () => {
      await save.click();
      await expect(fieldErrors).toHaveText([text.enterName, text.enterEmail]);
      await expect(name).toBeFocused();
    });

    await test.step("a fixed field's message goes", async () => {
      await name.fill("Kari Nordmann");
      await expect(fieldErrors).toHaveText([text.enterEmail]);
      await email.fill("kari@example.com");
      await expect(fieldErrors).toHaveCount(0);
    });

    await test.step("a threshold with a decimal comma is the field's error, and nothing is posted", async () => {
      await threshold.fill("12,5");
      await expect(threshold).toHaveValue("12,5");
      await save.click();
      await expect(fieldErrors).toHaveText([text.enterThreshold]);
      await expect(threshold).toBeFocused();
      await threshold.fill("150");
      await expect(fieldErrors).toHaveCount(0);
      expect(saves.bodies).toEqual([]);
    });

    await test.step("Save posts the edited draft, is disabled in flight, then shows the server's answer", async () => {
      await save.click();
      await expect.poll(() => saves.bodies.length, { message: "the route holds the save's request" }).toBe(1);
      expect(saves.bodies[0]).toEqual({ ...OPENING_DRAFT, name: "Kari Nordmann", email: "kari@example.com" });
      await expect(save).toBeDisabled();
      saves.release();

      await expect(settingsRegions(page).answer).toHaveText(text.saved);
      await expect(save).toBeEnabled();
      await expect(settingsRegions(page).state).toHaveText(text.unchanged);
      await expect(name).toHaveValue("Kari Nordmann");
      await expect(email).toHaveValue("kari@example.com");
    });

    expect(errors).toEqual([]);
    await context.close();
  });
}

// Unit under test: the form's edits as field-level messages (DraftEdit, applied by editDraft in update). Oracle: the
// body the browser posts, which must carry both of two edits dispatched in one task, before the form renders again:
// a draft rebuilt from the last render would keep only the second.
test("keeps two edits made in one task", async ({ browser }) => {
  const context = await contextFor(browser, { browserLocale: EXPECTED.en.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  const saves = await holdFirstSave(page);
  await page.goto("/settings");
  await adopted(page);
  await expect(page.locator("input[name=name]")).toBeEnabled();

  await page.evaluate(() => {
    for (const [field, value] of [
      ["name", "Kari Nordmann"],
      ["email", "kari@example.com"],
    ] as const) {
      const input = document.querySelector(`input[name=${field}]`);
      if (input instanceof HTMLInputElement) {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
  });
  saves.release();
  await page.getByRole("button", { name: EXPECTED.en.save }).click();

  await expect.poll(() => saves.bodies.length, { message: "the browser posts the save" }).toBe(1);
  expect(saves.bodies[0]).toEqual({ ...OPENING_DRAFT, name: "Kari Nordmann", email: "kari@example.com" });
  await expect(settingsRegions(page).answer).toHaveText(EXPECTED.en.saved);
  expect(errors).toEqual([]);
  await context.close();
});

// Unit under test: what Back restores of the settings form (its `restore`, run when the Router leaves the entry). Oracle:
// the form after Back: no answer shown and Save enabled, though the save was in flight when the visitor left, so the
// state it restores waits on no request; the draft as the visitor left it, which the form restores by decision; and a
// second Save that the server answers.
test("restores a form left mid-save as ready to save again", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.nb;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  const saves = await holdFirstSave(page);
  await page.goto("/settings");
  await adopted(page);
  const name = page.locator("input[name=name]");
  const save = page.getByRole("button", { name: text.save });
  await expect(name).toBeEnabled();
  await name.fill("Kari Nordmann");
  await save.click();
  await expect.poll(() => saves.bodies.length, { message: "the route holds the save's request" }).toBe(1);
  await expect(save).toBeDisabled();

  await page.locator("[data-slot=sidebar]").getByRole("link", { name: text.overview }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.overview);
  saves.release();
  await page.goBack();

  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.settings);
  await expect(name).toHaveValue("Kari Nordmann");
  await expect(save).toBeEnabled();
  await expect(settingsRegions(page).answer).toHaveText("");
  await save.click();
  await expect(settingsRegions(page).answer).toHaveText(text.saved);
  expect(saves.bodies).toHaveLength(2);
  expect(errors).toEqual([]);
  await context.close();
});

// Unit under test: the form's submission state (SettingsForm's `submission` in src/components/settings-form.ts), which
// a new submission replaces whole, so a draft with a field to fix shows its error without the last save's answer.
// Oracle: the Bokmål confirmation and name error from expected-text.ts, and the form's contract: the server's answer
// belongs to the submission that produced it, so the next one, valid or not, clears it.
test("clears the last save's answer when the next submission has a field to fix", async ({ browser }) => {
  const text: ExpectedText = EXPECTED.nb;
  const context = await contextFor(browser, { browserLocale: text.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto("/settings");
  await adopted(page);
  const { answer } = settingsRegions(page);
  const name = page.locator("input[name=name]");
  const save = page.getByRole("button", { name: text.save });
  await save.click();
  await expect(answer).toHaveText(text.saved);

  await name.fill("");
  await save.click();

  await expect(page.locator("[data-slot=field-error]")).toHaveText([text.enterName]);
  await expect(answer).toHaveText("");
  expect(errors).toEqual([]);
  await context.close();
});

// Ask the API to save an oversized body with Node's own client and keep the request open, never ending it. With its
// length stated, the request says it is a mebibyte and sends no byte of it: only the header is past the limit. In
// chunks, with no length stated, it sends "ø" 8,193 times, 16,386 bytes in UTF-8 (two each) but 8,193 characters, so
// only a server that counts bytes finds it past the limit. Resolves with the status, the cache header and the JSON
// body of the response the server sends meanwhile, then drops the request. A server that reads a body whole before it
// answers, or counts characters, never answers this one, so the test that awaits it fails at its timeout, a hang guard.
async function postUnended(
  framing: "length" | "chunked",
  headers: Readonly<Record<string, string>>
): Promise<{ readonly status: number; readonly cacheControl: string | undefined; readonly json: unknown }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    readonly status: number;
    readonly cacheControl: string | undefined;
    readonly json: unknown;
  }>();
  const requestHeaders =
    framing === "length"
      ? { ...headers, "content-type": "application/json", "content-length": String(1024 * 1024) }
      : { ...headers, "content-type": "application/json" };
  const request = httpRequest(
    `${ORIGIN}/api/settings`,
    { method: "POST", headers: requestHeaders },
    (response) => {
      const chunks: Array<Buffer> = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          cacheControl: response.headers["cache-control"],
          json: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
      });
      response.on("error", reject);
    }
  );
  // The server may close the socket once it has answered, while the request still waits to send the rest.
  request.on("error", () => undefined);
  if (framing === "length") {
    request.flushHeaders();
  } else {
    // Written in two parts, so the request sends at least two chunks.
    request.write("ø".repeat(4097));
    request.write("ø".repeat(4096));
  }

  try {
    return await promise;
  } finally {
    request.destroy();
  }
}

// Ask the API to save `body` with Node's own client, framed as the browser's request API cannot send it: its length
// stated, or in two chunks with none, and end the request. Resolves with the status, the cache header and the JSON body.
async function postRaw(
  body: string,
  framing: "length" | "chunked",
  headers: Readonly<Record<string, string>>
): Promise<{ readonly status: number; readonly cacheControl: string | undefined; readonly json: unknown }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    readonly status: number;
    readonly cacheControl: string | undefined;
    readonly json: unknown;
  }>();
  // A chunked body states no length: Node's client frames it with Transfer-Encoding when the header is absent.
  const requestHeaders =
    framing === "length"
      ? { ...headers, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }
      : { ...headers, "content-type": "application/json" };
  const request = httpRequest(
    `${ORIGIN}/api/settings`,
    { method: "POST", headers: requestHeaders },
    (response) => {
      const chunks: Array<Buffer> = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          cacheControl: response.headers["cache-control"],
          json: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
      });
      response.on("error", reject);
    }
  );
  // A request the server answers before it has read the whole body may see its socket closed mid-write.
  request.on("error", reject);
  if (framing === "chunked") {
    // Two writes with no stated length: Node frames them as chunks.
    const half = Math.floor(body.length / 2);
    request.write(body.slice(0, half));
    request.end(body.slice(half));
  } else {
    request.end(body);
  }

  return promise;
}

test.describe("POST /api/settings", () => {
  // Unit under test: the API's answer to a draft that saves (answerSettings in src/settings-api.ts, through the route
  // in server.ts, with resolveIntlConfig on the request). Oracle: the Bokmål confirmation from expected-text.ts, the
  // settings it saved, parsed from the draft as sent, and RFC 9111's rule for a response that varies by cookie and
  // Accept-Language.
  test("saves a draft and confirms it in the request's language", async ({ request }) => {
    const response = await request.post("/api/settings", {
      data: OPENING_DRAFT,
      headers: { "accept-language": "nb-NO" },
    });

    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("private, no-store");
    expect(await response.json()).toEqual({
      _tag: "Saved",
      message: EXPECTED.nb.saved,
      saved: OPENING_SETTINGS,
    });
  });

  // Unit under test: the route's reading of a body it cannot decode (server.ts reads the text, answerSettings decodes
  // it). Oracle: RFC 9110 §15.5.1, 400 for a request the server will not process because of the client's error, never
  // a 500, and RFC 9111's rule for a response that varies by cookie; the Swedish refusal from expected-text.ts, from the
  // locale cookie over Accept-Language.
  test("turns back a body that is no JSON with a 400, in the cookie's language", async ({ request }) => {
    const response = await request.post("/api/settings", {
      // A Buffer goes out byte for byte; a string Playwright may serialize as JSON first.
      data: Buffer.from("{name:"),
      headers: {
        "content-type": "application/json",
        "accept-language": "fi-FI",
        cookie: `${COOKIES.locale}=sv`,
      },
    });

    expect(response.status()).toBe(400);
    expect(response.headers()["cache-control"]).toBe("private, no-store");
    expect(await response.json()).toEqual({ _tag: "Invalid", message: EXPECTED.sv.invalidSettings });
  });

  // Unit under test: the route's reading of a body's bytes (server.ts reads them, answerSettings decodes them as UTF-8
  // in fatal mode). Oracle: the WHATWG Encoding Standard's fatal UTF-8 decoder, which refuses 0xFF, a byte UTF-8 never
  // uses, here inside an otherwise valid name; RFC 9110 §15.5.1's 400; RFC 9111's rule for a response that varies by
  // cookie; and the Finnish refusal from expected-text.ts. A route that read the body as text would have saved the
  // name with U+FFFD in it.
  test("turns back a body that is not UTF-8 with a 400, in the request's language", async ({ request }) => {
    const [before, after] = JSON.stringify({ ...OPENING_DRAFT, name: "Ingrid|Haugen" }).split("|");
    const response = await request.post("/api/settings", {
      data: Buffer.concat([Buffer.from(before ?? ""), Buffer.from([0xff]), Buffer.from(after ?? "")]),
      headers: { "content-type": "application/json", "accept-language": "fi-FI" },
    });

    expect(response.status()).toBe(400);
    expect(response.headers()["cache-control"]).toBe("private, no-store");
    expect(await response.json()).toEqual({ _tag: "Invalid", message: EXPECTED.fi.invalidSettings });
  });

  // Unit under test: the route's body limit (effect's MaxBodySize at SETTINGS_BODY_LIMIT in server.ts, and
  // answerTooLarge). Oracle: RFC 9110 §15.5.14, 413 for content larger than the server will process, answered while
  // the request is still open, so the server never waits for a body past the limit: a stated length past it refused
  // from the header alone, before any byte of the body, and a chunked body past it in bytes, though under it in
  // characters, refused as its bytes arrive; the Finnish refusal from expected-text.ts; and a body exactly at the limit,
  // which is read whole and answered as a draft, here a 400 since its padding makes it no draft.
  for (const framing of ["length", "chunked"] as const) {
    test(`refuses a body past 16 KiB with a 413, its length ${framing === "length" ? "stated" : "chunked"}`, async () => {
      const headers = { "accept-language": "fi-FI" };
      // Past the limit by its stated length alone, or by its bytes and not its characters, the request left open: the
      // answer must come before the body ends.
      const over = await postUnended(framing, headers);

      expect(over).toEqual({
        status: 413,
        cacheControl: "private, no-store",
        json: { _tag: "Invalid", message: EXPECTED.fi.tooLarge },
      });

      const inside = await postRaw(" ".repeat(BODY_LIMIT), framing, headers);

      expect(inside).toEqual({
        status: 400,
        cacheControl: "private, no-store",
        json: { _tag: "Invalid", message: EXPECTED.fi.invalidSettings },
      });
    });
  }
});

// Unit under test: the locale switch on the Settings page (SwitchLocale over createLocaleSwitcher: the locale cookie,
// then a reload), from a browser whose Accept-Language picks Bokmål, so the page after each switch proves the stored
// choice won over the header. Oracle: each locale's text from expected-text.ts and the cookie's value; and a message
// only the client renders, a field's error after Save, in the new locale: the client re-renders with the catalog the
// browser loaded, so a loader that imports another locale's catalog shows that locale's text.
test("switches the language on the Settings page, over the browser's own", async ({ browser }) => {
  const context = await contextFor(browser, { browserLocale: EXPECTED.nb.browserLocale, scripts: "on" });
  const page = await context.newPage();
  const errors = collectErrors(page);
  await page.goto("/settings");
  await adopted(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(EXPECTED.nb.settings);

  // Each switch waits on the last one's reload, so they run in turn.
  const switchTo = (locale: Locale) =>
    test.step(`to ${locale}`, async () => {
      const text: ExpectedText = EXPECTED[locale];
      await page.getByRole("button", { name: text.language }).click();
      // The reload's document: its `lang` is the new locale's, and it hydrates again.
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await adopted(page);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(text.settings);
      await expect(page.getByRole("navigation", { name: text.languageLabel })).toBeVisible();
      await expect(page.getByRole("button", { name: text.language })).toHaveAttribute("aria-pressed", "true");
      const cookies = await context.cookies(ORIGIN);
      expect(cookies.find(({ name }) => name === COOKIES.locale)?.value).toBe(locale);
      const name = page.locator("input[name=name]");
      await expect(name).toBeEnabled();
      await name.fill("");
      await page.getByRole("button", { name: text.save }).click();
      await expect(page.locator("[data-slot=field-error]")).toHaveText([text.enterName]);
    });

  await switchTo("en");
  await switchTo("sv");
  await switchTo("fi");

  expect(errors).toEqual([]);
  await context.close();
});
