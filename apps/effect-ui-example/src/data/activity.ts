// The overview's latest activity, ported from Fuse's app-shell block (power-data.ts at Fuse af6cd60a): what happened,
// each entry with the figures its sentence names. The entries about February's run take their figures from the run
// (data/billing.ts), so the activity says what the table shows.
import { INVOICE_RUN, INVOICES_ISSUED_ON } from "./billing.ts";
import { osloMidnight } from "./market.ts";

/** One entry in the overview's activity list: what happened, with the figures its sentence names. */
export type Activity =
  | {
      readonly _tag: "PriceAlert";
      readonly id: string;
      readonly at: Date;
      readonly ore: number;
      /** The quarter-hour the price passes the threshold, the evening's peak. */
      readonly peakAt: Date;
      readonly customers: number;
    }
  | { readonly _tag: "Readings"; readonly id: string; readonly at: Date; readonly day: Date }
  | {
      readonly _tag: "MoveIn";
      readonly id: string;
      readonly at: Date;
      readonly customers: number;
      readonly later: number;
      readonly startsOn: Date;
    }
  | {
      readonly _tag: "Payments";
      readonly id: string;
      readonly at: Date;
      readonly paid: number;
      readonly overdue: number;
    }
  | {
      readonly _tag: "InvoiceRun";
      readonly id: string;
      readonly at: Date;
      readonly invoices: number;
      readonly dueOn: Date;
      readonly directDebitDueOn: Date;
    };

/** The overview's latest activity, newest first. */
export const ACTIVITY: ReadonlyArray<Activity> = [
  {
    _tag: "PriceAlert",
    id: "price-alert-no1",
    at: new Date("2026-03-29T12:45:00+02:00"),
    ore: 115,
    peakAt: new Date("2026-03-29T19:00:00+02:00"),
    customers: 312,
  },
  {
    _tag: "Readings",
    id: "readings-0328",
    at: new Date("2026-03-29T07:10:00+02:00"),
    day: osloMidnight(2026, 2, 28),
  },
  {
    _tag: "MoveIn",
    id: "move-in-0328",
    at: new Date("2026-03-28T16:30:00+01:00"),
    customers: 12,
    later: 9,
    startsOn: osloMidnight(2026, 3, 1),
  },
  {
    _tag: "Payments",
    id: "payments-0327",
    at: new Date("2026-03-27T09:05:00+01:00"),
    paid: INVOICE_RUN.stateCounts.Paid,
    overdue: INVOICE_RUN.stateCounts.Overdue,
  },
  {
    _tag: "InvoiceRun",
    id: "invoice-run-0306",
    at: INVOICES_ISSUED_ON,
    invoices: INVOICE_RUN.count,
    // The run's two due dates: the others', then the direct-debit customers', a month later.
    dueOn: INVOICE_RUN.dueDates[0],
    directDebitDueOn: INVOICE_RUN.dueDates.at(-1) ?? INVOICE_RUN.dueDates[0],
  },
];
