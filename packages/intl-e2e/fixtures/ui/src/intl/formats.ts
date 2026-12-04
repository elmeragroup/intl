import type { Formats } from "@elmeragroup/intl/core";

// The app's named styles, one module-level object both sides import (and elmera-intl.json names for the compiler): the
// server's adapter carries it, and the client attaches it after decoding the request's choice, since `formats` never
// crosses the wire. `short` overrides the built-in short date, `clock` and `price` are styles of their own, so a client
// that forgot them renders differently from the server.
export const formats = {
  dateTime: {
    short: { year: "numeric", month: "short", day: "numeric" },
    clock: { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
  },
  number: { price: { style: "currency", currency: "NOK" } },
} satisfies Formats;
