import type { Formats } from "@elmeragroup/intl/core";

// The app's named styles, one module-level object both sides import (and elmera-intl.json names for the compiler): the
// server's adapter carries it, and the client attaches it after decoding the request's choice, since `formats` never
// crosses the wire. `intlOf` caches by identity, so it is never rebuilt per request or per render. JSON values only.
export const formats = {
  dateTime: {
    // `{due, date, short}` and `format.dateTime(date, "short")`: "March 20, 2026", over the built-in "3/20/26". A client
    // without `formats` renders the built-in, so the two sides would disagree.
    short: { year: "numeric", month: "long", day: "numeric" },
    // `{at, time, hourMinute}`: a time of day, "7:00 PM" or "19:00". Its own name, not `short`: a style named like a
    // built-in one merges over it key by key, so `{at, time, short}` would take the calendar fields above and print a
    // date.
    hourMinute: { hour: "numeric", minute: "numeric" },
    // The market's calendar: a day of Oslo's market (a billing period's end, the day readings are for, the day supply
    // starts) is the same day wherever the visitor is, so these styles carry the market's zone, which wins over the
    // request's. An instant (a due time, a quarter-hour, an activity's time) takes the request's zone, through the
    // styles above.
    //
    // `{from, date, marketDayMonth}`: a day of a month, "February 1", as the billing period's ends read. The period is
    // a message of two dates, not `format.dateTimeRange`: Node's ICU and Chromium's write an English range's spaces
    // differently, and the page must hydrate to the server's text.
    marketDayMonth: { month: "long", day: "numeric", timeZone: "Europe/Oslo" },
    // `{day, date, marketDay}`: a market day in full, "March 28, 2026".
    marketDay: { year: "numeric", month: "long", day: "numeric", timeZone: "Europe/Oslo" },
    // A market month, "March 2026", as the daily chart's legend names this year's and last year's.
    marketMonth: { month: "long", year: "numeric", timeZone: "Europe/Oslo" },
  },
  number: {
    // `{total, number, price}` and `format.number(total, "price")`: kroner, as the retailer bills in every language,
    // under the locale's narrow symbol ("kr", or "NOK" in Finnish, which has none), as Fuse's currency cells write them.
    // A style only the app defines: a client without it renders a plain number.
    price: { style: "currency", currency: "NOK", currencyDisplay: "narrowSymbol" },
    // `{change, number, change}`: a change as a signed percentage, such as "-3.1%" or "+12%".
    change: { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" },
    // `{price, number, spot}`: a spot price in øre, with one fraction digit at most, such as "41.9".
    spot: { maximumFractionDigits: 1 },
  },
} satisfies Formats;
