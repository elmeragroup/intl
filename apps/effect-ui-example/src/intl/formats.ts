import type { Formats } from "@elmeragroup/intl/core";

// The app's named styles, one module-level object both sides import (and elmera-intl.json names for the compiler): the
// server's adapter carries it, and the client attaches it after decoding the request's choice, since `formats` never
// crosses the wire. `intlOf` caches by identity, so it is never rebuilt per request or per render. JSON values only.
export const formats = {
  // `{due, date, short}`: "March 20, 2026", over the built-in "3/20/26". A client without `formats` renders the
  // built-in, so the two sides would disagree.
  dateTime: {
    short: { year: "numeric", month: "long", day: "numeric" },
  },
  // `{total, number, price}`: kroner under the locale's narrow symbol ("kr", or "NOK" in Finnish, which has none). A
  // style only the app defines: a client without it renders a plain number.
  number: {
    price: { style: "currency", currency: "NOK", currencyDisplay: "narrowSymbol" },
  },
} satisfies Formats;
