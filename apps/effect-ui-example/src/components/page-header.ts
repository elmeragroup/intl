// The top of every page, ported from Fuse's app-shell block (page-header.tsx at Fuse af6cd60a): its heading and
// description, already translated by the page, and the page's own actions at the end. The document's title is the
// root's `head` (app.ts), from the same page list.
import type * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";

import { Heading } from "@elmeragroup/fuse-effect/heading";
import { Text } from "@elmeragroup/fuse-effect/text";

/** What a page's header shows. */
export type PageHeaderOptions<Msg, R> = {
  /** The page's name, translated. */
  readonly title: string;
  /** One line under it, translated. */
  readonly description: string;
  /**
   * Whether a client navigation led here: the heading is then the page's `[autofocus]` element, which effect/ui's
   * browser Router focuses once the navigation settles, so the next Tab starts in the page. The first load (the
   * server's render and its hydration) keeps the browser's own focus.
   */
  readonly arrived: boolean;
  /** Buttons or a status at the header's end. */
  readonly actions?: ReadonlyArray<View.Input<Msg, R>> | undefined;
};

/**
 * A page's heading, description and actions.
 *
 * @param h - The page's view helper.
 * @param options - The translated title and description, whether a navigation led here, and the actions.
 * @returns The header's view.
 */
export function pageHeader<Msg, R = never>(h: Html.H<Msg>, options: PageHeaderOptions<Msg, R>) {
  // Takes focus from script only, so it has no ring: no key put it there.
  const heading = Heading(h, { level: 1, size: "2xl", noMargin: true })
    .attr("tabindex", "-1")
    .class("outline-none")
    .children(options.title);

  return h.div
    .class("md:px-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3 px-4 pt-6 pb-2")
    .children(
      h.div
        .class("flex min-w-0 flex-col gap-1")
        .children(
          options.arrived ? heading.attr("autofocus", "") : heading,
          Text(h, { variant: "muted", size: "sm" }).children(options.description)
        ),
      options.actions === undefined || options.actions.length === 0
        ? null
        : h.div.class("flex flex-wrap items-center gap-2").children(...options.actions)
    );
}
