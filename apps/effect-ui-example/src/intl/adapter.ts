// The server's intl adapter: the app's policy (locale.ts) over a request's cookies and Accept-Language, and the
// catalogs `/compile`'s `loadCatalog` compiled from the POs at start with the app's `formats`. Node runs the server as
// written, so no bundler compiles a `*.po` import here; the client's bundle compiles the same POs through the Vite
// plugin, and the two compilers meet in the Playwright specs.
import * as Effect from "effect/Effect";
import * as Cookies from "effect/http/Cookies";
import * as Schema from "effect/Schema";
import { fileURLToPath } from "node:url";

import { loadCatalog } from "@elmeragroup/intl/compile";
import type { Catalog, RequestLike, ServerAdapter } from "@elmeragroup/intl/core";

import { formats } from "./formats.ts";
import type { Locale } from "./locale.ts";
import { LOCALE_COOKIE, TIME_ZONE_COOKIE, chooseLocale, chooseTimeZone, parseLocale } from "./locale.ts";

/** A PO did not compile for its locale with the app's `formats`. */
export class CatalogNotCompiled extends Schema.TaggedError<CatalogNotCompiled>()("CatalogNotCompiled", {
  /** The locale it was compiled for. */
  locale: Schema.String,
  /** The compiler's own report. */
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `the ${this.locale} catalog does not compile with the app's formats`;
  }
}

// English is the source language: its catalog is nb.po's msgids, compiled for `en`, as the client's `nb.po?source`.
const PO_FILES = { en: "nb.po", nb: "nb.po", sv: "sv.po", fi: "fi.po" } as const satisfies Record<
  Locale,
  string
>;

const compile = (locale: Locale) =>
  Effect.suspend(() => {
    const loaded = loadCatalog(fileURLToPath(new URL(PO_FILES[locale], import.meta.url)), locale, {
      formats,
    });

    return loaded._tag === "Compiled"
      ? Effect.succeed(loaded.catalog)
      : Effect.fail(new CatalogNotCompiled({ locale, cause: loaded }));
  });

// A cookie's value, percent-decoded, if the request sends it.
const cookie = (request: RequestLike, name: string): string | undefined =>
  Cookies.parseHeader(request.headers.get("cookie") ?? "")[name];

/**
 * The app's adapter, over its four catalogs compiled once: the locale cookie, else the best of Accept-Language
 * (Norwegian and Nynorsk as Bokmål), else English; the zone cookie, else Oslo.
 *
 * @returns The adapter, or `CatalogNotCompiled` naming the first locale whose PO does not compile.
 */
export const makeAdapter = Effect.fn("makeAdapter")(function* () {
  const catalogs = {
    en: yield* compile("en"),
    nb: yield* compile("nb"),
    sv: yield* compile("sv"),
    fi: yield* compile("fi"),
  } satisfies Record<Locale, Catalog>;
  const adapter: ServerAdapter = {
    resolveLocale: (request) =>
      chooseLocale(cookie(request, LOCALE_COOKIE), request.headers.get("accept-language")),
    resolveTimeZone: (request) => chooseTimeZone(cookie(request, TIME_ZONE_COOKIE)),
    // `resolveLocale` answers only a locale the app ships; any other is the adapter's own defect.
    loadCatalog: (locale) => {
      const known = parseLocale(locale);

      return known === undefined
        ? Promise.reject(new Error(`no catalog for ${locale}: resolveLocale answers only the app's locales`))
        : Promise.resolve(catalogs[known]);
    },
    formats,
  };

  return adapter;
});
