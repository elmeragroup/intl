// February's invoices, ported from Fuse's app-shell block (power-data.ts at Fuse af6cd60a), and their run in summary:
// one module, so the rows and every fact about them come from the same place. The rows are generated once, for the
// first 72 metering points supplied all month; every count, total and due date a page shows (the run's facts, the
// count in each state, the overdue badge) is derived from those rows, never stated beside them.
import { osloMidnight, VAT_RATE } from "./market.ts";
import type { ContractType, PriceArea } from "./market.ts";
import { METERING_POINTS } from "./metering-points.ts";
import { CONSUMPTION_SHARE, SPOT_MARKUP_ORE } from "./power-data.ts";
import { round, seeded } from "./seeded-random.ts";

/** An invoice state's tag. */
export type InvoiceStateTag = "Paid" | "Open" | "Overdue" | "Credited";

/** Every invoice state, in the order the overview and the filter list them. */
export const INVOICE_STATE_TAGS = [
  "Paid",
  "Open",
  "Overdue",
  "Credited",
] as const satisfies ReadonlyArray<InvoiceStateTag>;

/** Where an invoice is in its life. Each state carries what only it knows. */
export type InvoiceState =
  | { readonly _tag: "Paid"; readonly paidOn: Date }
  | { readonly _tag: "Open" }
  | { readonly _tag: "Overdue" }
  | { readonly _tag: "Credited"; readonly creditNote: string };

/** One line of an invoice, in kr with VAT excluded: the energy at its price, or the monthly fee. */
export type InvoiceLine =
  | {
      readonly _tag: "Energy";
      readonly contract: ContractType;
      readonly kwh: number;
      /** The price per kWh, in øre with VAT excluded. */
      readonly priceOre: number;
      readonly amount: number;
    }
  | { readonly _tag: "MonthlyFee"; readonly amount: number };

/** One customer's invoice for February 2026. */
export type Invoice = {
  readonly number: string;
  readonly customer: string;
  readonly meteringPointId: string;
  readonly priceArea: PriceArea;
  readonly contract: ContractType;
  readonly issuedOn: Date;
  readonly dueOn: Date;
  readonly energyKwh: number;
  readonly lines: readonly [InvoiceLine, ...Array<InvoiceLine>];
  /** The VAT in kr; zero in NO4, where households in Northern Norway pay no VAT on electricity. */
  readonly vat: number;
  /** What the customer pays, in kr. */
  readonly total: number;
  readonly state: InvoiceState;
};

// How many invoices the run sends.
const INVOICE_COUNT = 72;

// The states the generated invoices take in turn, by their place in the run: 8 paid, 2 open, 1 overdue and 1 credited
// in every 12. How the fixtures are made; what the run holds is counted from its rows (INVOICE_RUN).
const STATE_CYCLE = [
  "Paid",
  "Paid",
  "Open",
  "Paid",
  "Paid",
  "Overdue",
  "Paid",
  "Paid",
  "Open",
  "Paid",
  "Paid",
  "Credited",
] as const satisfies ReadonlyArray<InvoiceStateTag>;

// February's average spot price per area, in øre per kWh with VAT excluded. Typed by hand.
const FEBRUARY_SPOT = {
  NO1: 88.2,
  NO2: 84.6,
  NO3: 41.3,
  NO4: 18.9,
  NO5: 79.8,
} as const satisfies Readonly<Record<PriceArea, number>>;

const CONTRACT_PRICE_ORE = { fixed: 99, variable: 89.9 } as const;
const MONTHLY_FEE_KR = 49;

function februaryPriceOre(contract: ContractType, priceArea: PriceArea): number {
  return contract === "spot" ? FEBRUARY_SPOT[priceArea] + SPOT_MARKUP_ORE : CONTRACT_PRICE_ORE[contract];
}

/** The day February's invoices went out: 09:00 on 6 March 2026 in Oslo. */
export const INVOICES_ISSUED_ON = new Date("2026-03-06T09:00:00+01:00");

/** The period February's invoices bill: the whole month, from its first midnight in Oslo to its last instant. */
export const BILLING_PERIOD = {
  from: osloMidnight(2026, 1, 1),
  until: new Date(osloMidnight(2026, 2, 1).getTime() - 1),
} as const;

function invoices(): ReadonlyArray<Invoice> {
  const random = seeded(202_602);

  return METERING_POINTS.filter((point) => point.status !== "onboarding")
    .slice(0, INVOICE_COUNT)
    .map((point, index): Invoice => {
      const energyKwh = Math.round(point.annualKwh * (CONSUMPTION_SHARE[1] / 100));
      const priceOre = round(februaryPriceOre(point.contract, point.priceArea), 2);
      const energy = round((energyKwh * priceOre) / 100, 2);
      const subtotal = round(energy + MONTHLY_FEE_KR, 2);
      const vat = point.priceArea === "NO4" ? 0 : round(subtotal * VAT_RATE, 2);
      const tag = STATE_CYCLE[index % STATE_CYCLE.length] ?? "Paid";
      const number = `INV-2602-${String(index + 1).padStart(4, "0")}`;
      const state: InvoiceState =
        tag === "Paid"
          ? { _tag: "Paid", paidOn: osloMidnight(2026, 2, 10 + Math.floor(random() * 10)) }
          : tag === "Credited"
            ? { _tag: "Credited", creditNote: `CN-2603-${String(index + 1).padStart(4, "0")}` }
            : { _tag: tag };

      return {
        number,
        customer: point.customer,
        meteringPointId: point.id,
        priceArea: point.priceArea,
        contract: point.contract,
        issuedOn: INVOICES_ISSUED_ON,
        // Open invoices are direct-debit customers', due a month after the others.
        dueOn: tag === "Open" ? osloMidnight(2026, 3, 7) : osloMidnight(2026, 2, 20),
        energyKwh,
        lines: [
          { _tag: "Energy", contract: point.contract, kwh: energyKwh, priceOre, amount: energy },
          { _tag: "MonthlyFee", amount: MONTHLY_FEE_KR },
        ],
        vat,
        total: round(subtotal + vat, 2),
        state,
      };
    });
}

/** February's invoices, for the first 72 points that were supplied all month. */
export const INVOICES: ReadonlyArray<Invoice> = invoices();

/** February's invoice run as its pages state it: how many invoices, what they charged, when they fall due. */
export type InvoiceRun = {
  /** How many invoices went out. */
  readonly count: number;
  /** What they charged together, VAT included, in kroner. */
  readonly total: number;
  /** Every due date of the run, once each, earliest first; a run has at least one. */
  readonly dueDates: readonly [Date, ...Array<Date>];
  /** How many invoices are in each state. */
  readonly stateCounts: Readonly<Record<InvoiceStateTag, number>>;
};

function invoiceRun(): InvoiceRun {
  const [first, ...rest] = [...new Set(INVOICES.map((invoice) => invoice.dueOn.getTime()))]
    .toSorted((left, right) => left - right)
    .map((time) => new Date(time));

  if (first === undefined) {
    throw new Error("February's invoice run has no invoices: the fixtures are broken.");
  }

  return {
    count: INVOICES.length,
    total: round(
      INVOICES.reduce((sum, invoice) => sum + invoice.total, 0),
      2
    ),
    dueDates: [first, ...rest],
    stateCounts: {
      Paid: INVOICES.filter((invoice) => invoice.state._tag === "Paid").length,
      Open: INVOICES.filter((invoice) => invoice.state._tag === "Open").length,
      Overdue: INVOICES.filter((invoice) => invoice.state._tag === "Overdue").length,
      Credited: INVOICES.filter((invoice) => invoice.state._tag === "Credited").length,
    },
  };
}

/**
 * February's invoice run, computed once from its invoices: the table's filter, the sidebar's overdue badge, the
 * overview's welcome and summary, the activity and the invoices page all read it, so none counts on its own.
 */
export const INVOICE_RUN: InvoiceRun = invoiceRun();
