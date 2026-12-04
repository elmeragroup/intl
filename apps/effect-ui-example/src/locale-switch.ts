// The locale switch: store the visitor's choice where the server's adapter reads it (the locale cookie), then reload,
// so the server renders the page in the new locale and the client loads that locale's catalog. `/core`'s
// `createLocaleSwitcher` orders the switches (the latest click wins); an effect/ui Command runs it, so a view issues a
// switch as data and the browser-only work runs only in the browser, never while the server renders.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";

import { createLocaleSwitcher } from "@elmeragroup/intl/core";

import { LOCALE_COOKIE } from "./intl/locale.ts";

// A year: the choice outlives the session, as a language preference does.
const MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

// One queue for the page, which the reload replaces. Building it touches nothing: the port's steps run only when a
// switch does, in the browser.
const switchLocale = createLocaleSwitcher({
  persist: (locale) => {
    document.cookie = `${LOCALE_COOKIE}=${encodeURIComponent(locale)}; Path=/; Max-Age=${String(MAX_AGE_SECONDS)}; SameSite=Lax`;
  },
  refreshServer: () => {
    location.reload();
  },
});

/**
 * Switch the page to `locale`: store it in the locale cookie and reload. Silent: the reload replaces the page, and
 * neither step can fail (a cookie write and a reload throw nothing), so the component hears nothing back; a switch a
 * later click supersedes is that click's to finish.
 */
export const SwitchLocale = Command.make("SwitchLocale", { args: { locale: Schema.String } }, ({ locale }) =>
  Effect.promise(() => switchLocale(locale)).pipe(Effect.as(Component.noop))
);
