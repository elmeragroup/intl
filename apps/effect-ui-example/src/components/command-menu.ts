// The command menu, ported from Fuse's app-shell block (command-menu.tsx at Fuse af6cd60a), as Start's header renders
// it: a search button in the header, and ⌘K or Ctrl+K anywhere in the app, open Fuse's Command palette in its dialog.
// It goes to every page, and matches every word typed against each page's name and search words, both in the
// visitor's language. A pick pushes the page through effect/ui's Router, which moves focus to the new page's heading.
// Start's actions (the sidebar, the appearance and copying the link) are not ported. Whether it is open is the shell's
// (app-shell.ts), which closes it on every navigation; the menu asks to open and close it with its events.
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Html from "effect/ui/html/Html";
import * as HtmlKeyboard from "effect/ui/html/HtmlKeyboard";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";
import * as UiStruct from "effect/ui/UiStruct";

import { Button } from "@elmeragroup/fuse-effect/button";
import { Command as Palette, CommandDialog } from "@elmeragroup/fuse-effect/command";
import type { CommandGroupedItem } from "@elmeragroup/fuse-effect/command";
import { MagnifyingGlass } from "@elmeragroup/fuse-effect/icons";
import { Kbd, KbdGroup } from "@elmeragroup/fuse-effect/kbd";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";

import { PlatformSchema } from "../data/platform.ts";
import { fuseLocale } from "../intl/locale.ts";
import { AppRoutes } from "../routes.ts";
import { APP_PAGES } from "./app-config.ts";
import type { AppPage } from "./app-config.ts";

// The pages as commands the Router pushes.
const NAVIGABLE = Router.navigable(AppRoutes);

const MenuMessage = UiSchema.TaggedEnum({
  Requested: { open: Schema.Boolean },
  Toggled: {},
  Typed: { value: Schema.String },
  Picked: { value: Schema.String },
});

/** What the menu asks of the shell, which owns whether it is open. */
export const CommandMenuEvents = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
});

// Whether a page's name or search words hold every word of the query, compared in the page's language.
function matches(label: string, keywords: string, query: string, locale: string): boolean {
  const haystack = `${label} ${keywords}`.toLocaleLowerCase(locale);

  return query
    .toLocaleLowerCase(locale)
    .split(/\s+/u)
    .every((word) => haystack.includes(word));
}

/** The header's search button and the command menu it opens. */
export const CommandMenu = Html.component({
  name: "CommandMenu",
  // Whether the dialog is open, which the shell owns, and the visitor's platform, which the server read from the
  // request, so the hint is the same on the server and after hydration.
  props: Schema.Struct({ open: Schema.Boolean, platform: PlatformSchema }),
  // The search typed.
  model: Schema.Struct({ query: Schema.String }),
  message: MenuMessage,
  events: CommandMenuEvents,
  reads: { intl: IntlKey },
  // The search was the last visit's: Back and Forward bring it back empty.
  restore: (model) => UiStruct.evolve(model, { query: "" }),
}).make({
  init: () => ({ query: "" }),
  update: {
    // Each opening starts with an empty search.
    Requested: ($, { open }) =>
      open
        ? $.evolve({ query: () => "" }).emit(CommandMenuEvents.RequestedOpen())
        : $.emit(CommandMenuEvents.RequestedClose()),
    Toggled: ($) =>
      $.props.open
        ? $.emit(CommandMenuEvents.RequestedClose())
        : $.evolve({ query: () => "" }).emit(CommandMenuEvents.RequestedOpen()),
    Typed: ($, { value }) => $.evolve({ query: () => value }),
    // The push's navigation closes the menu too, through the shell; the request closes it at once, whatever page the
    // visitor picked, the one they are on included.
    Picked: ($, { value }) => {
      const page = APP_PAGES.find((candidate) => candidate.id === value);
      const closed = $.emit(CommandMenuEvents.RequestedClose());

      return page === undefined ? closed : closed.run(Command.asNoop(NAVIGABLE[page.id].push()));
    },
  },
  // ⌘K or Ctrl+K anywhere, in a field or a dialog too, as in Start: the browser's own use of it gives way.
  subscriptions: () => [
    HtmlSubscription.onDocument(
      "keydown",
      HtmlKeyboard.shortcuts([
        { key: "k", mod: true, whileTyping: true, whileModal: true, message: MenuMessage.Toggled() },
      ]),
      { preventDefault: true }
    ),
  ],
  view: (h, model) => {
    const intl = h.reads.intl;
    const { t } = intlOf(intl);
    const pages = t("Pages");
    const item = (page: AppPage): CommandGroupedItem & { readonly keywords: string } => ({
      value: page.id,
      label: t.from(page.label),
      keywords: t.from(page.keywords),
      group: pages,
    });
    const items = APP_PAGES.map((page) => item(page)).filter((command) =>
      matches(command.label, command.keywords, model.query, intl.locale)
    );

    return CommandDialog(h, {
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => MenuMessage.Requested({ open: true }),
        RequestedClose: () => MenuMessage.Requested({ open: false }),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div.children(
          dialog
            .trigger(
              Button(h, { variant: "outline", size: "sm" })
                .attr("aria-label", t("Search"))
                .attr("aria-keyshortcuts", "Meta+K Control+K")
                .class("sm:w-56 sm:justify-start")
            )
            .children(
              MagnifyingGlass(h).attr("data-icon", "inline-start"),
              h.span.class("sm:inline hidden").children(t("Search…")),
              // The caps repeat the shortcut the button's `aria-keyshortcuts` names, so screen readers skip them.
              KbdGroup(h)
                .attr("aria-hidden", "true")
                .class("sm:inline-flex ml-auto hidden")
                .children(Kbd(h).children(h.props.platform === "Apple" ? "⌘" : "Ctrl"), Kbd(h).children("K"))
            ),
          dialog.content(
            { label: t("Search pages and actions") },
            Palette(h, {
              props: {
                value: model.query,
                items,
                grouped: true,
                filter: "none",
                label: t("Search pages and actions"),
                placeholder: t("Search pages and actions"),
                locale: fuseLocale(intl.locale),
              },
              onEmit: {
                Updated: ({ value }) => MenuMessage.Typed({ value }),
                Picked: ({ value }) => MenuMessage.Picked({ value }),
              },
              view: (palette) =>
                h.div.children(
                  palette.searchInput(),
                  palette.empty(h.div).children(t("No page or action matches.")),
                  palette.list(h.div).children(
                    palette.itemGroups.map(({ group, items: rows }) =>
                      palette.group({ element: h.div.key(group), group }).children(
                        palette.groupLabel({ element: h.div, group }).children(group),
                        rows.map((row) => {
                          const page = APP_PAGES.find((candidate) => candidate.id === row.value);

                          return palette
                            .item({ element: h.div.key(row.value), value: row.value })
                            .children(page === undefined ? null : page.icon(h), row.label);
                        })
                      )
                    )
                  ),
                  palette
                    .footer(h.div)
                    .children(palette.navigateHint(), palette.selectHint(), palette.closeHint())
                ),
            })
          )
        ),
    });
  },
});
