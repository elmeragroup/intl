// An entry's basis: what an agent saw of an entry when the to-do list handed it out, so `apply` writes only over the
// entry the agent saw. The wire key names the entry, but it is a 7-character hash of the msgid and the context, and two
// sources can share one (`Order 577786` and `Order 634976` both give `pp1p7wo`): after `extract` replaces one with the
// other, a value prepared for the old source would land on the new one under the same wire key. So the basis pins the
// entry's source identity too, beside its translation state.
import { createHash } from "node:crypto";

import type { PoEntry } from "./po";
import { canonicalFlags } from "./po";

// Characters of the digest a basis keeps: 48 bits, plenty to tell one entry's states apart, short enough to echo back.
const BASIS_LENGTH = 8;

/**
 * An entry's basis: a short hash of its context (msgctxt, null when none), its source (msgid), its msgstr and its flag
 * set in canonical form (`canonicalFlags`), so the flags' order and repeats, which `formatPo` normalizes, never change
 * it, and another source or context, a changed msgstr, or an added or removed flag (`fuzzy`, `ignore-same`) does.
 * (Plurals are ICU in the msgid, so the source covers them.)
 *
 * @param entry - The entry's context, msgid, msgstr and flags.
 * @returns The basis, `BASIS_LENGTH` base64url characters.
 */
export function entryBasis(entry: Pick<PoEntry, "context" | "source" | "translation" | "flags">): string {
  // A JSON array is unambiguous: no field can spell another split of the same characters, and null is no string.
  return createHash("sha256")
    .update(
      JSON.stringify([entry.context ?? null, entry.source, entry.translation, canonicalFlags(entry.flags)])
    )
    .digest("base64url")
    .slice(0, BASIS_LENGTH);
}
