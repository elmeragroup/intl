// An entry's basis: what an agent saw of a translation when the to-do list handed it out, so `apply` overwrites only text the
// agent saw. The wire key already pins the msgid and the context; the basis pins the rest of the entry's state.
import { createHash } from "node:crypto";

import type { PoEntry } from "./po";
import { canonicalFlags } from "./po";

// Characters of the digest a basis keeps: 48 bits, plenty to tell one entry's states apart, short enough to echo back.
const BASIS_LENGTH = 8;

/**
 * An entry's basis: a short hash of its msgstr and its flag set in canonical form (`canonicalFlags`), so the flags'
 * order and repeats, which `formatPo` normalizes, never change it, and a changed msgstr or an added or removed flag
 * (`fuzzy`, `ignore-same`) does.
 *
 * @param entry - The entry's msgstr and flags.
 * @returns The basis, `BASIS_LENGTH` base64url characters.
 */
export function entryBasis(entry: Pick<PoEntry, "translation" | "flags">): string {
  // A JSON array is unambiguous: no msgstr or flag can spell another split of the same characters.
  return createHash("sha256")
    .update(JSON.stringify([entry.translation, canonicalFlags(entry.flags)]))
    .digest("base64url")
    .slice(0, BASIS_LENGTH);
}
