// A Node program without React: one line per locale, each from its own compiled catalog. scripts/e2e.ts runs the built
// file and compares what it prints.
import { createIntl } from "@elmeragroup/intl/core";

import { formats } from "./intl/formats";
import brand from "./intl/nb-x-guen.po";
import nb from "./intl/nb.po";
import en from "./intl/nb.po?source";
import sv from "./intl/sv.po";

for (const [locale, catalog] of Object.entries({ en, nb, "nb-x-guen": brand, sv })) {
  const { t } = createIntl({ locale, catalog, timeZone: "Europe/Oslo", formats });
  process.stdout.write(`${t("Your order")}: ${t("{total, number, price} in total", { total: 1234.5 })}\n`);
}
