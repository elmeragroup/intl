// An invoice state as a badge, the one renderer every place a state shows uses: the invoices table and its Sheet, and
// the overview's run summary, which counts the invoices in each state beside its name.
import type * as Html from "effect/ui/html/Html";

import { Badge } from "@elmeragroup/fuse-effect/badge";
import type { IntlConfig } from "@elmeragroup/intl/core";
import { intlOf } from "@elmeragroup/intl/ui";

import type { InvoiceStateTag } from "../data/billing.ts";
import { INVOICE_STATE_LABELS } from "../intl/messages.ts";

// Each state's tone.
const TONES = {
  Paid: "soft-success",
  Open: "soft-info",
  Overdue: "soft-destructive",
  Credited: "muted",
} as const satisfies Readonly<Record<InvoiceStateTag, string>>;

/** What a state's badge says: the state's name, or its name and how many invoices are in it. */
export type InvoiceStateBadgeContent =
  | { readonly _tag: "Name" }
  | { readonly _tag: "Count"; readonly count: number };

/**
 * An invoice state as a badge, in the visitor's language.
 *
 * @param h - The view helper.
 * @param intl - The visitor's config, `h.reads.intl`.
 * @param tag - The state.
 * @param content - Its name alone, or its name and a count.
 * @returns The badge.
 */
export function invoiceStateBadge<Msg>(
  h: Html.H<Msg>,
  intl: IntlConfig,
  tag: InvoiceStateTag,
  content: InvoiceStateBadgeContent
) {
  const { t, format } = intlOf(intl);
  const name = t.from(INVOICE_STATE_LABELS[tag]);

  return Badge(h, { size: "sm", variant: TONES[tag] }).children(
    content._tag === "Name" ? name : `${name} ${format.number(content.count)}`
  );
}
