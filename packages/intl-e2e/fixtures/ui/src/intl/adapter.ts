// The server's intl adapter: the app's policy for a request's locale and zone, over catalogs `/compile`'s
// `loadCatalog` compiled from nb.po at startup with the app's `formats` (Node runs the server as written, so no bundler
// compiles a `*.po` import). The compiler dry-formats every message with those styles, as `vite build` does for the
// client, so a style `Intl` rejects fails the start. The client attaches the same catalogs through the Vite plugin, so
// the two compilers meet in the gates.
import * as Effect from "effect/Effect";
import * as Cookies from "effect/http/Cookies";
import * as Schema from "effect/Schema";
import { fileURLToPath } from "node:url";

import { loadCatalog } from "@elmeragroup/intl/compile";
import type { RequestLike, ServerAdapter } from "@elmeragroup/intl/core";
import { negotiateLocale } from "@elmeragroup/intl/core";

import { formats } from "./formats.ts";

const LOCALES = ["en", "nb"] as const;
// Two zones, so a request's choice of zone shows in its dates.
const ZONES = ["Europe/Oslo", "Asia/Tokyo"] as const;

type Locale = (typeof LOCALES)[number];

/** nb.po did not compile for a locale. */
export class CatalogNotCompiled extends Schema.TaggedError<CatalogNotCompiled>()("CatalogNotCompiled", {
  /** The locale it was compiled for. */
  locale: Schema.String,
  /** The compiler's own report. */
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `nb.po does not compile for ${this.locale} with the app's formats`;
  }
}

const PO = fileURLToPath(new URL("nb.po", import.meta.url));

const compile = (locale: Locale) =>
  Effect.suspend(() => {
    const loaded = loadCatalog(PO, locale, { formats });

    return loaded._tag === "Compiled"
      ? Effect.succeed(loaded.catalog)
      : Effect.fail(new CatalogNotCompiled({ locale, cause: loaded }));
  });

// A cookie's value, percent-decoded, if the request sends it.
const cookie = (request: RequestLike, name: string): string | undefined =>
  Cookies.parseHeader(request.headers.get("cookie") ?? "")[name];

const oneOf = <const T extends string>(values: ReadonlyArray<T>, value: string | undefined): T | undefined =>
  values.find((candidate) => candidate === value);

/**
 * The app's adapter, over its catalogs compiled once: a `locale` cookie, else the best of Accept-Language (Norwegian
 * and Nynorsk as Bokmål), else English; a `zone` cookie, else Oslo.
 *
 * @returns The adapter, or `CatalogNotCompiled` when nb.po does not compile.
 */
export const makeAdapter = Effect.fn("makeAdapter")(function* () {
  const catalogs = { en: yield* compile("en"), nb: yield* compile("nb") };
  const adapter: ServerAdapter = {
    resolveLocale: (request) =>
      oneOf(LOCALES, cookie(request, "locale")) ??
      negotiateLocale(request.headers.get("accept-language"), LOCALES, { aliases: { no: "nb", nn: "nb" } }) ??
      "en",
    resolveTimeZone: (request) => oneOf(ZONES, cookie(request, "zone")) ?? "Europe/Oslo",
    // `resolveLocale` answers only a locale of LOCALES; any other is the adapter's own defect.
    loadCatalog: (locale) => {
      const known = oneOf(LOCALES, locale);

      return known === undefined
        ? Promise.reject(
            new Error(`no catalog for ${locale}: resolveLocale answers only ${LOCALES.join(", ")}`)
          )
        : Promise.resolve(catalogs[known]);
    },
    formats,
  };

  return adapter;
});
