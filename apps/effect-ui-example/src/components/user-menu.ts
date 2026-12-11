// The user menu at the header's end, ported from Fuse's app-shell block (user-menu.tsx at Fuse af6cd60a), as Start's
// header renders it: who is signed in and a link to Settings, in Fuse's DropdownMenu. The Settings entry is a link the
// browser router follows. Whether the menu is open is the shell's (app-shell.ts), which closes it on every navigation;
// the menu asks to open and close it with its events. Start's appearance choice and its sign-out toast are not ported.
import * as Schema from "effect/Schema";
import * as Html from "effect/ui/html/Html";
import * as UiSchema from "effect/ui/UiSchema";

import { Avatar } from "@elmeragroup/fuse-effect/avatar";
import { Button } from "@elmeragroup/fuse-effect/button";
import { DropdownMenu } from "@elmeragroup/fuse-effect/dropdown-menu";
import { Gear } from "@elmeragroup/fuse-effect/icons";
import { IntlKey, intlOf } from "@elmeragroup/intl/ui";

import { SIGNED_IN } from "../data/signed-in.ts";
import { SIGNED_IN_ROLE } from "../intl/messages.ts";
import { APP_PAGE_BY_ID } from "./app-config.ts";

const SETTINGS = APP_PAGE_BY_ID.Settings;

const UserMenuMessage = UiSchema.TaggedEnum({
  Requested: { open: Schema.Boolean },
});

/** What the menu asks of the shell, which owns whether it is open. */
export const UserMenuEvents = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
});

/** The signed-in user's avatar and menu. */
export const UserMenu = Html.component({
  name: "UserMenu",
  props: Schema.Struct({ open: Schema.Boolean }),
  model: Schema.Null,
  message: UserMenuMessage,
  events: UserMenuEvents,
  reads: { intl: IntlKey },
}).make({
  init: () => null,
  update: {
    Requested: ($, { open }) =>
      $.emit(open ? UserMenuEvents.RequestedOpen() : UserMenuEvents.RequestedClose()),
  },
  view: (h) => {
    const { t } = intlOf(h.reads.intl);
    const settings = t.from(SETTINGS.label);

    return DropdownMenu(h, {
      key: "user-menu",
      props: { open: h.props.open, align: "end", items: [{ value: "settings", label: settings }] },
      onEmit: {
        RequestedOpen: () => UserMenuMessage.Requested({ open: true }),
        RequestedClose: () => UserMenuMessage.Requested({ open: false }),
        Picked: () => UserMenuMessage.Requested({ open: false }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
      },
      view: (menu) =>
        h.div.children(
          menu
            .trigger({
              element: Button(h, { variant: "ghost", size: "icon-sm" }).attr(
                "aria-label",
                t("Account menu for {name}", { name: SIGNED_IN.name })
              ),
            })
            .children(
              Avatar(h, {
                props: {},
                view: (avatar) =>
                  avatar
                    .root(h.span.class("size-7"))
                    .children(avatar.fallback(h.span)?.children(SIGNED_IN.initials)),
              })
            ),
          menu.content(
            { class: "w-60" },
            menu
              .group({ element: h.div, group: "account" })
              .children(
                menu
                  .groupLabel({ element: h.div, group: "account" })
                  .children(
                    h.span.class("text-sm font-medium block text-foreground").children(SIGNED_IN.name),
                    h.span.class("text-xs font-normal block truncate").children(t.from(SIGNED_IN_ROLE)),
                    h.span.class("text-xs font-normal block truncate").children(SIGNED_IN.email)
                  )
              ),
            menu.separator(h.div),
            menu
              .linkItem({ element: h.a.attr("href", SETTINGS.href), value: "settings", closeOnClick: true })
              .children(Gear(h), settings)
          )
        ),
    });
  },
});
