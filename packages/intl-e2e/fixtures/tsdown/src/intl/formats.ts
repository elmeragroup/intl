import type { Formats } from "@elmeragroup/intl/core";

// The app's named style, in a module of its own so elmera-intl's compiler loads the same definition (elmera-intl.json).
export const formats = {
  number: { price: { style: "currency", currency: "NOK" } },
} satisfies Formats;
