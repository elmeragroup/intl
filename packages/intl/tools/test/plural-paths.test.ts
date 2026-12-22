import { describe, expect, test } from "vitest";

import { resolveFormats } from "@elmeragroup/intl/internal/icu";

import { judgeTranslation, sourceSlots } from "../src/catalog-check";

// Unit under test: `judgeTranslation`'s `PluralCountDropped` and `ExactCaseDropped`, through the judge every command
// calls. Oracle: each outcome written by hand from CLDR's plural rules, as the first block asserts Node selects them, and
// from the runtime's dispatch (an exact `=N`, else the category's arm, else `other`).

// Every category below that an outcome relies on, written out by hand from CLDR and asserted against the running Node
// first: when this fails, CLDR moved, not the rules.
const CATEGORIES: ReadonlyArray<readonly [string, "cardinal" | "ordinal", number, string]> = [
  ["en", "cardinal", 0, "other"],
  ["en", "cardinal", 1, "one"],
  ["en", "cardinal", 2, "other"],
  ["de", "cardinal", 0, "other"],
  ["de", "cardinal", 1, "one"],
  ["de", "cardinal", 2, "other"],
  ["pt", "cardinal", 0, "one"],
  ["pt", "cardinal", 1, "one"],
  ["pt", "cardinal", 2, "other"],
  ["pt", "cardinal", 3, "other"],
  ["pt", "cardinal", -1, "one"],
  ["nb", "cardinal", 0, "other"],
  ["sv", "cardinal", 0, "other"],
  ["fi", "cardinal", 0, "other"],
  ["ru", "cardinal", 0, "many"],
  ["ru", "cardinal", 1, "one"],
  ["ru", "cardinal", 2, "few"],
  ["ru", "cardinal", 21, "one"],
  ["fr", "cardinal", 999_999, "other"],
  ["fr", "cardinal", 1_000_000, "many"],
  ["fr", "cardinal", 2_000_000, "many"],
  ["ja", "cardinal", 0, "other"],
  ["ja", "cardinal", 1, "other"],
  ["nb", "cardinal", 1, "one"],
  ["en-GB", "ordinal", 0, "other"],
  ["en-GB", "ordinal", 1, "one"],
  ["en-GB", "ordinal", 4, "other"],
  ["en-GB", "ordinal", 21, "one"],
];

describe("the categories the outcomes rely on", () => {
  test.for(CATEGORIES)(
    "Node's %s %s rules select %s as the table does",
    ([locale, type, value, category]) => {
      expect(new Intl.PluralRules(locale, { type }).select(value)).toBe(category);
    }
  );
});

const judge = (source: string, translation: string, locale: string, formats = resolveFormats(undefined)) =>
  judgeTranslation(
    { source, context: undefined, translation, references: [], comments: [], flags: [] },
    source,
    sourceSlots(source),
    { file: `messages/${locale}.po`, locale, formats }
  )
    .problems.filter(({ code }) => code === "PluralCountDropped" || code === "ExactCaseDropped")
    .map(({ code, message }) => `${code}: ${message}`);

const dropped = (selector: string, key: string, first: number, second: number) =>
  `PluralCountDropped: ${selector} arm \`${key}\` renders one text for ${first} and ${second} without showing the count, where the source tells them apart`;

const droppedEach = (
  selector: string,
  first: string,
  firstCount: number,
  second: string,
  secondCount: number
) =>
  `PluralCountDropped: ${selector} arms \`${first}\` for ${firstCount} and \`${second}\` for ${secondCount} render one text without showing the count, where the source tells them apart`;

const droppedBranch = (selector: string, key: string, argument: string, first: number, second: number) =>
  `PluralCountDropped: ${selector} arm \`${key}\` renders one text for ${argument} = ${first} and ${argument} = ${second}, with no plural on ${argument} and without showing it, where the source tells them apart`;

const shiftedShared = (selector: string, key: string, first: number, second: number) =>
  `PluralCountDropped: ${selector} arm \`${key}\` renders one text for ${first} and ${second} (both counts display the same number after applying the offset), where the source tells them apart`;

const shiftedEach = (
  selector: string,
  first: string,
  firstCount: number,
  second: string,
  secondCount: number
) =>
  `PluralCountDropped: ${selector} arms \`${first}\` for ${firstCount} and \`${second}\` for ${secondCount} render one text (both counts display the same number after applying the offset), where the source tells them apart`;

// One witness shows the count and the other does not: neither "without showing the count" nor "both counts display".
const mixedShared = (selector: string, key: string, first: number, second: number) =>
  `PluralCountDropped: ${selector} arm \`${key}\` renders one text for ${first} and ${second}, where the source tells them apart`;

const mixedEach = (
  selector: string,
  first: string,
  firstCount: number,
  second: string,
  secondCount: number
) =>
  `PluralCountDropped: ${selector} arms \`${first}\` for ${firstCount} and \`${second}\` for ${secondCount} render one text, where the source tells them apart`;

const GOALS = "{n, plural, one {# goal} other {# goals}}";
const FILES = "{n, plural, one {# file} other {# files}}";
// m's `=2` arm shows m under two offsets for n = 1 and n = 2, and n itself past them.
const ROUNDED_M =
  "{m, plural, =2 {{n, plural, =1 {{m, plural, offset:-9007199254740990 other {#}}} =2 {{m, plural, offset:-9007199254740991 other {#}}} other {{n, number} / {m, number}}}} other {{n, number} / #}}";

describe("PluralCountDropped", () => {
  test.for([
    // de `other` takes 0 and 2..: one text for all of them.
    [
      "de other without the count",
      GOALS,
      "de",
      "{n, plural, one {# Ziel} other {Ziele}}",
      [dropped("{n, plural}", "other", 0, 2)],
    ],
    // An outer exact `=5000` (outside the sample, so a class of no counts) still leads to the inner plural.
    [
      "an inner arm behind an outer =5000",
      "{m, plural, =5000 {{n, plural, one {# goal} other {# goals}}} other {# milestones}}",
      "de",
      "{m, plural, =5000 {{n, plural, one {# Ziel} other {Ziele}}} other {# Meilensteine}}",
      [dropped("{n, plural}", "other", 0, 2)],
    ],
    // pt (Brazilian) `one` is 0 and 1; English's `one {One goal}` covers 1 alone, so it puts no exemption on n.
    [
      "pt one covering 0 and 1",
      "{n, plural, one {One goal} other {# goals}}",
      "pt",
      "{n, plural, one {Uma meta} other {# metas}}",
      [dropped("{n, plural}", "one", 0, 1)],
    ],
    [
      "pt one with =0 taking 0",
      "{n, plural, one {One goal} other {# goals}}",
      "pt",
      "{n, plural, =0 {Nenhuma meta} one {Uma meta} other {# metas}}",
      [],
    ],
    [
      "nb one covering 1 alone",
      "{n, plural, one {One meter} other {# meters}}",
      "nb",
      "{n, plural, one {én måler} other {# målere}}",
      [],
    ],
    [
      "sv one covering 1 alone",
      "{n, plural, one {One meter} other {# meters}}",
      "sv",
      "{n, plural, one {én måler} other {# målere}}",
      [],
    ],
    [
      "fi one covering 1 alone",
      "{n, plural, one {One meter} other {# meters}}",
      "fi",
      "{n, plural, one {én måler} other {# målere}}",
      [],
    ],
    // ru `one` is 1, 21, 31...
    [
      "ru one without the count",
      FILES,
      "ru",
      "{n, plural, one {файл} few {# файла} many {# файлов} other {# файла}}",
      [dropped("{n, plural}", "one", 1, 21)],
    ],
    // Without `few` and `many`, 0 (many) and 2 (few) fall through to `other`.
    [
      "ru other taking the missing few and many",
      FILES,
      "ru",
      "{n, plural, one {# файл} other {файлов}}",
      [dropped("{n, plural}", "other", 0, 2)],
    ],
    // fr `many` is 1,000,000 and its multiples, in the sample as 1e6 and 2e6.
    [
      "fr many without the count",
      FILES,
      "fr",
      "{n, plural, one {# fichier} many {de fichiers} other {# fichiers}}",
      [dropped("{n, plural}", "many", 1_000_000, 2_000_000)],
    ],
    // With offset:1 the category is of n - 1: the sample shifted by the offset holds 1,000,001 and 2,000,001.
    [
      "fr many under offset:1",
      "{n, plural, offset:1 one {# other file} other {# other files}}",
      "fr",
      "{n, plural, offset:1 one {# autre fichier} many {de fichiers} other {# autres fichiers}}",
      [dropped("{n, plural}", "many", 1_000_001, 2_000_001)],
    ],
    ["{n, number} before the selector", GOALS, "de", "{n, number} {n, plural, one {Ziel} other {Ziele}}", []],
    ["{n, number} inside the arm", GOALS, "de", "{n, plural, one {# Ziel} other {{n, number} Ziele}}", []],
    [
      "{n, number} inside a tag",
      "{n, plural, one {# goal} other {<b>#</b> goals}}",
      "de",
      "{n, plural, one {# Ziel} other {<b>{n, number}</b> Ziele}}",
      [],
    ],
    // One arm repeated under each branch of a select, dropping the count in both, is one problem.
    [
      "the same arm dropping the count in two branches",
      "{g, select, female {{n, plural, one {# goal} other {# goals}}} other {{n, plural, one {# goal} other {# goals}}}}",
      "de",
      "{g, select, female {{n, plural, one {# Ziel} other {Ziele}}} other {{n, plural, one {# Ziel} other {Ziele}}}}",
      [dropped("{n, plural}", "other", 0, 2)],
    ],
    [
      "{n, number} beside an enclosing select",
      "{g, select, female {{n, plural, one {# goal} other {# goals}}} other {{n, plural, one {# goal} other {# goals}}}}",
      "de",
      "{n, number} {g, select, female {{n, plural, one {Ziel} other {Ziele}}} other {{n, plural, one {Ziel} other {Ziele}}}}",
      [],
    ],
    // The parser reads a `#` inside a nested select as literal text, and the runtime renders it so.
    [
      "a # inside a nested select",
      "{g, select, female {{n, plural, one {# goal} other {# goals}}} other {{n, plural, one {# goal} other {# goals}}}}",
      "de",
      "{n, plural, one {# Ziel} other {{g, select, female {# Ziele} other {# Ziele}}}}",
      [dropped("{n, plural}", "other", 0, 2)],
    ],
    // The source's own `other` shows no count: it does not tell 0 and 2 apart either.
    [
      "a source that drops the count itself",
      "{n, plural, one {# ticket} other {tickets}}",
      "de",
      "{n, plural, one {# Ticket} other {Tickets}}",
      [],
    ],
    // en-GB ordinals: `other` is 0, 4, 5...
    [
      "an ordinal other without #",
      "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}",
      "en-GB",
      "{n, selectordinal, one {#st} two {#nd} few {#rd} other {th}}",
      [dropped("{n, selectordinal}", "other", 0, 4)],
    ],
    // On `s = hide` the source renders "Goals" for every count, the translation "Ziele": neither shows it there.
    [
      "a branch where the source hides the count too",
      "{s, select, hide {Goals} other {{n, plural, other {# goals}}}}",
      "de",
      "{n, plural, other {{s, select, hide {Ziele} other {{n, number} Ziele}}}}",
      [],
    ],
    // `one` takes 0 and 1, but an inner `=0` renders 0 through another leaf than 1.
    [
      "pt one split by an inner =0",
      GOALS,
      "pt",
      "{n, plural, one {{n, plural, =0 {Nenhuma meta} other {Uma meta}}} other {# metas}}",
      [],
    ],
    // The outer plural's `#` shows n inside the inner plural's arms.
    [
      "a # bound to an enclosing plural on the same argument",
      GOALS,
      "de",
      "{n, plural, other {# {n, plural, one {Ziel} other {Ziele}}}}",
      [],
    ],
    // A `#` under offset:1 displays n - 1: still the count, shown beside the second plural.
    [
      "a # under an offset beside another plural on the same argument",
      "{n, plural, offset:1 other {#}} {n, plural, offset:1 one {other user} other {other users}} waiting",
      "nb",
      "{n, plural, offset:1 other {#}} {n, plural, offset:1 one {annen bruker} other {andre brukere}} venter",
      [],
    ],
    // With offset:-1 `one` is n + 1 in pt's 0 and 1: among counts, n = 0 alone (n = -1 is none).
    [
      "pt one under a negative offset",
      "{n, plural, offset:-1 one {One person} other {# people}}",
      "pt",
      "{n, plural, offset:-1 one {Uma pessoa} other {# pessoas}}",
      [],
    ],
    // The source renders "Ready" for 1 (outer `one`) and for 0 (outer `other`, then `one` of n + 1): one text, so it does
    // not tell 0 and 1 apart, and pt's `one` may render one text for both.
    [
      "a source rendering one text for 0 and 1 through different arms",
      "{n, plural, one {Ready} other {{n, plural, offset:-1 one {Ready} other {Pending}}}}",
      "pt",
      "{n, plural, one {Pronto} other {Pendente}}",
      [],
    ],
    [
      "a source rendering one text for 0 and 1 beside counts it shows",
      "{n, plural, one {Standard plan} other {{n, plural, offset:-1 one {Standard plan} other {# plans}}}}",
      "pt",
      "{n, plural, one {Plano padrão} other {# planos}}",
      [],
    ],
    // pt's `one` takes 0 and 1; an inner `=0` and `other` render the same words for both, which the source tells apart.
    [
      "pt one rendering one text for 0 and 1 through an inner =0 and other",
      "{n, plural, =0 {# goals} one {One goal} other {# goals}}",
      "pt",
      "{n, plural, one {{n, plural, =0 {Uma meta} other {Uma meta}}} other {# metas}}",
      [dropped("{n, plural}", "one", 0, 1)],
    ],
    [
      "pt one rendering other words for 0 through an inner =0",
      "{n, plural, =0 {# goals} one {One goal} other {# goals}}",
      "pt",
      "{n, plural, one {{n, plural, =0 {Nenhuma meta} other {Uma meta}}} other {# metas}}",
      [],
    ],
    // 0 and 1 render one text through two arms of one plural, sharing none: the problem names each count's own arm (the
    // runtime takes `=0` for 0 and pt's `one` for 1), not one arm for both.
    [
      "one text for 0 and 1 through =0 and one",
      "{n, plural, =0 {# goals} one {One goal} other {# goals}}",
      "pt",
      "{n, plural, =0 {Uma meta} one {Uma meta} other {# metas}}",
      [droppedEach("{n, plural}", "=0", 0, "one", 1)],
    ],
    // The reviewer's: the source's `=0 {No goals}` and `one {One goal}` are each one count's alone.
    [
      "one text for 0 and 1 through =0 and one, a source with words of its own for each",
      "{n, plural, =0 {No goals} one {One goal} other {# goals}}",
      "pt",
      "{n, plural, =0 {Uma meta} one {Uma meta} other {# metas}}",
      [droppedEach("{n, plural}", "=0", 0, "one", 1)],
    ],
    // Where `view` is `compact` the translation has no plural on n: "In der Warteschlange" for 0 and 1, which the source
    // shows ("Waiting: 0", "Waiting: 1"). No arm on n to name, so the problem names the branch.
    [
      "a branch whose plural the translation replaces with one text",
      "{view, select, compact {Waiting: {n, number}} other {{n, plural, one {# person is waiting} other {# people are waiting}}}}",
      "de",
      "{view, select, compact {In der Warteschlange} other {{n, plural, one {# Person wartet} other {# Personen warten}}}}",
      [droppedBranch("{view, select}", "compact", "n", 0, 1)],
    ],
    // The reviewer's: where `mode` is `summary`, "Ziele" for 0 and 1, which the source shows ("0 goals", "1 goal").
    [
      "a select branch dropping the source's plural",
      "{mode, select, summary {{n, plural, one {# goal} other {# goals}}} other {{n, plural, one {Total: # goal} other {Total: # goals}}}}",
      "de",
      "{mode, select, summary {Ziele} other {{n, plural, one {Gesamt: # Ziel} other {Gesamt: # Ziele}}}}",
      [droppedBranch("{mode, select}", "summary", "n", 0, 1)],
    ],
    // A select on another argument that never mentions n, beside or inside the branch, is not where the plural went
    // missing: the problem names `view`'s `compact`, once, whichever value g takes.
    [
      "a branch dropping its plural beside a select that never mentions the count",
      "{view, select, compact {Waiting: {n, number}} other {{n, plural, one {# person is waiting} other {# people are waiting}}}} {g, select, a {x} other {y}}",
      "de",
      "{view, select, compact {In der Warteschlange} other {{n, plural, one {# Person wartet} other {# Personen warten}}}} {g, select, a {x} other {y}}",
      [droppedBranch("{view, select}", "compact", "n", 0, 1)],
    ],
    [
      "a branch dropping its plural around a select that never mentions the count",
      "{view, select, compact {{g, select, a {Waiting: {n, number}} other {Queue: {n, number}}}} other {{n, plural, one {# person is waiting} other {# people are waiting}}}}",
      "de",
      "{view, select, compact {{g, select, a {In der Warteschlange} other {Warteschlange}}} other {{n, plural, one {# Person wartet} other {# Personen warten}}}}",
      [droppedBranch("{view, select}", "compact", "n", 0, 1)],
    ],
    // No arm of the translation mentions n, so no branch is where it went missing: the whole message is.
    [
      "a translation without the count beside a select that never mentions it",
      `${GOALS} {g, select, a {x} other {y}}`,
      "de",
      "Ziele {g, select, a {x} other {y}}",
      [
        "PluralCountDropped: the translation renders one text for n = 0 and n = 1, with no plural on n and without showing it, where the source tells them apart",
      ],
    ],
    // No selector at all: "Ziele" for every count, which the source shows. (PlaceholderMismatch reports the missing
    // {n} too; this rule says what that costs the reader.)
    [
      "a translation without the plural or the count",
      GOALS,
      "de",
      "Ziele",
      [
        "PluralCountDropped: the translation renders one text for n = 0 and n = 1, with no plural on n and without showing it, where the source tells them apart",
      ],
    ],
    // Another argument printed beside the plural is held fixed: the source tells 1 apart ("One goal"), no other count.
    [
      "a plain argument beside a plural that hides the count",
      "{s}: {n, plural, one {One goal} other {Goals}}",
      "de",
      "{s}: {n, plural, one {Ein Ziel} other {Ziele}}",
      [],
    ],
    [
      "a select beside a plural that hides the count",
      "{s, select, a {A} other {B}}: {n, plural, one {One goal} other {Goals}}",
      "de",
      "{s, select, a {A} other {B}}: {n, plural, one {Ein Ziel} other {Ziele}}",
      [],
    ],
    // "Kurz" is 1 alone where s = a, and 0 alone (n + 1 is de's `one`) elsewhere: one count per value of s, never two.
    [
      "one text for 1 under one value of a select and for 0 under another",
      "{s, select, a {{n, plural, one {One item} other {# items}}} other {{n, plural, offset:-1 one {No items} other {# items}}}}",
      "de",
      "{s, select, a {{n, plural, one {Kurz} other {# Dinge}}} other {{n, plural, offset:-1 one {Kurz} other {# Dinge}}}}",
      [],
    ],
    // Only the count itself is no count when negative: where `target` is exactly -1 the runtime renders the inner plural,
    // whose de `other` renders "Ziele" for 0 and 2, which the source shows as "0 goals" and "2 goals".
    [
      "a branch another argument's negative exact key selects",
      "{target, plural, =-1 {{n, plural, one {# goal} other {# goals}}} other {Goals}}",
      "de",
      "{target, plural, =-1 {{n, plural, one {# Ziel} other {Ziele}}} other {Ziele}}",
      [dropped("{n, plural}", "other", 0, 2)],
    ],
    // The runtime renders `#` as the default number format of the value less the plural's offset, and an unstyled
    // `{m, number}` as the default number format of the value (icu.ts `formatDefaultNumber` for both): with offset 0 they
    // render the same text. The source renders "Available seats: <m>" for 0 and for 1, so it tells neither apart.
    [
      "# on a zero-offset plural and {m, number} in the source, one text",
      "{n, plural, =0 {{m, plural, other {Available seats: #}}} one {Available seats: {m, number}} other {Waiting: #. Available seats: {m, number}}}",
      "de",
      "{n, plural, =0 {Freie Plätze: {m, number}} one {Freie Plätze: {m, number}} other {Wartende: #. Freie Plätze: {m, number}}}",
      [],
    ],
    // The reviewer's: "Teams: <m>" for 0 (`=0`, {m, number}) and for 1 (`one`, a `#` on m without an offset), one text
    // in the source, so the translation's one text for both passes.
    [
      "# on a zero-offset plural and {m, number} in the source, one text (the reviewer's)",
      "{n, plural, =0 {Teams: {m, number}} one {{m, plural, other {Teams: #}}} other {# goals}}",
      "de",
      "{n, plural, =0 {Mannschaften: {m, number}} one {Mannschaften: {m, number}} other {# Ziele}}",
      [],
    ],
    // The reverse: the source shows n for every count; the translation renders "Freie Plätze: <m>" for 0 (`=0`, a `#` on
    // m) and for 1 (`one`, `{m, number}`), one text.
    [
      "# on a zero-offset plural and {m, number} in the translation, one text",
      "{n, plural, one {Waiting: # person.} other {Waiting: # people.}} Available seats: {m, number}",
      "de",
      "{n, plural, =0 {{m, plural, other {Freie Plätze: #}}} one {Freie Plätze: {m, number}} other {Wartende: #. Freie Plätze: {m, number}}}",
      [droppedEach("{n, plural}", "=0", 0, "one", 1)],
    ],
    // The reviewer's: the source's "No goals" and "One goal" are each one count's; the translation renders
    // "Mannschaften: <m>" for 0 (`=0`, {m, number}) and for 1 (`one`, a `#` on m without an offset), one text.
    [
      "# on a zero-offset plural and {m, number} in the translation, one text (the reviewer's)",
      "{n, plural, =0 {No goals. Teams: {m, number}} one {One goal. Teams: {m, number}} other {# goals. Teams: {m, number}}}",
      "de",
      "{n, plural, =0 {Mannschaften: {m, number}} one {{m, plural, other {Mannschaften: #}}} other {# Ziele. Mannschaften: {m, number}}}",
      [droppedEach("{n, plural}", "=0", 0, "one", 1)],
    ],
    // Under offset:1 the `#` renders m - 1, another text than {m, number}: the source tells 0 and 1 apart, and the
    // translation's {m, number} in both arms does not.
    [
      "# on a plural with an offset beside {m, number}",
      "{n, plural, =0 {Seats: {m, number}} one {{m, plural, offset:1 other {Seats: #}}} other {# goals}}",
      "de",
      "{n, plural, =0 {Plätze: {m, number}} one {Plätze: {m, number}} other {# Ziele}}",
      [droppedEach("{n, plural}", "=0", 0, "one", 1)],
    ],
    // A skeleton formats by the options it parses to, whatever their order or spelling: `::group-off sign-always` and
    // `::sign-always group-off` are one format (`+1200` for 1200), so the translation renders one text for 0 (`=0`) and
    // 1 (`one`), where the source shows n for every count.
    [
      "one number format in two skeleton spellings, one text",
      "{n, plural, other {# goals}} {m, number}",
      "de",
      "{n, plural, =0 {{m, number, ::group-off sign-always}} one {{m, number, ::sign-always group-off}} other {# Ziele {m, number}}}",
      [droppedEach("{n, plural}", "=0", 0, "one", 1)],
    ],
    // The reverse: the source's `::+!` and `::sign-always` are one format, so the source renders one text for 0 and 1,
    // and so does the translation, `::+!` in both arms.
    [
      "one number format in two skeleton spellings in the source, one text",
      "{n, plural, =0 {{m, number, ::+!}} =1 {{m, number, ::sign-always}} other {Other {m, number}}}",
      "nb",
      "{n, plural, =0 {{m, number, ::+!}} =1 {{m, number, ::+!}} other {Andre {m, number}}}",
      [],
    ],
    // A date skeleton formats by the options it parses to, whatever the order of its fields: `::yMMMd` and `::MMMdy` are
    // one format, so the translation renders one text for 0 (`=0`) and 1 (`one`), where the source shows n for every
    // count.
    [
      "one date format in two skeleton spellings, one text",
      "{n, plural, other {# goals}} {d, date, ::yMMMd}",
      "de",
      "{n, plural, =0 {{d, date, ::yMMMd}} one {{d, date, ::MMMdy}} other {# Ziele {d, date, ::yMMMd}}}",
      [droppedEach("{n, plural}", "=0", 0, "one", 1)],
    ],
    // ICU takes control characters in a named style. The `=0` arm formats m once, with a style whose name spells the
    // judge's own token delimiters between `a` and `b`; the `one` arm formats m twice, with `a` and `b`. One number is
    // never two: the translation renders two texts for 0 and 1, as the source does.
    [
      "a named style that spells the token delimiters, one number against two",
      "{n, plural, other {# goals}} {m, number}",
      "de",
      "{n, plural, =0 {{m, number, a\u0001\u00012\u0002m\u00020\u0002s:b}} one {{m, number, a}{m, number, b}} other {# Ziele {m, number}}}",
      [],
    ],
    // ICU takes control characters in literal text too. The `=0` arm's literal spells, delimiters and all, the token of
    // m formatted with the `integer` style, which the `one` arm formats: a literal is never a number, so the translation
    // renders two texts for 0 and 1, as the source does.
    [
      "a literal that spells a number's token, against that number",
      "{n, plural, other {# goals}} {m, number}",
      "de",
      '{n, plural, =0 {\u00012\u0002m\u00020\u0002"s:integer"\u0001} one {{m, number, integer}} other {# Ziele {m, number}}}',
      [],
    ],
    // A `#` displays the count less its plural's offset, `{n, number}` the count itself (icu.ts `OP_POUND1`, `OP_NUM`).
    // The witness's: `=1 {{n, number} treff}` renders "1 treff" for 1, and `other {# treff}` under offset:1 renders
    // "1 treff" for 2, where the source renders "1 result" and "2 results".
    [
      "{n, number} in one arm and a # under offset:1 in another, one text",
      "{n, plural, one {# result} other {# results}}",
      "nb",
      "{n, plural, offset:1 =0 {Ingen treff} =1 {{n, number} treff} other {# treff}}",
      [shiftedEach("{n, plural}", "=1", 1, "other", 2)],
    ],
    // The same past the smallest counts of each arm: `=5` renders "5 treff" for 5, and `other` renders it for 6.
    [
      "{n, number} in an =N arm and a # under offset:1, one text past the smallest counts",
      "{n, plural, one {# result} other {# results}}",
      "nb",
      "{n, plural, offset:1 =0 {Ingen treff} =5 {{n, number} treff} other {# treff}}",
      [shiftedEach("{n, plural}", "=5", 5, "other", 6)],
    ],
    // Both counts take the outer `other`: the inner `=1` shows 1, the inner `other` under offset:1 shows 2 - 1.
    [
      "{n, number} and a # under offset:1 in arms of an inner plural, one text",
      "{n, plural, one {# result} other {# results}}",
      "nb",
      "{n, plural, other {{n, plural, offset:1 =1 {{n, number} treff} other {# treff}}}}",
      [shiftedShared("{n, plural}", "other", 1, 2)],
    ],
    // The source renders "1 hits" for 1 and for 2 the same way, so it tells them not apart, and the translation may not.
    [
      "{n, number} and a # under offset:1 in the source, one text",
      "{n, plural, offset:1 =1 {{n, number} hits} other {# hits}}",
      "nb",
      "{n, plural, offset:1 =1 {{n, number} treff} other {# treff}}",
      [],
    ],
    // The same source, and a translation without the count for 1 and 2 ("ett treff"): the source renders "1 hits" for
    // both, so it tells neither apart, though it shows the count.
    [
      "{n, number} and a # under offset:1 in the source, one text without the count",
      "{n, plural, offset:1 =1 {{n, number} hits} other {# hits}}",
      "nb",
      "{n, plural, =1 {ett treff} =2 {ett treff} other {# treff}}",
      [],
    ],
    // 1 + 9007199254740991 and 2 + 9007199254740991 round to one number, so the `#` shows 1 and 2 alike, but the second
    // display shows each as it is: "9,007,199,254,740,992 / 1" and "9,007,199,254,740,992 / 2" are two texts.
    [
      "a # under an offset that rounds two counts alike, beside the count itself",
      "{n, plural, other {# results}}",
      "nb",
      "{n, plural, offset:-9007199254740991 =0 {{n, number} / {n, number}} other {# / {n, number}}}",
      [],
    ],
    // A display renders as the runtime formats it, beside the literal text: the source renders "1 hit" for 1 (`=1`'s
    // literal) and for 2 (`#` under offset:1 shows 2 - 1), so it tells them not apart, and the translation may not.
    [
      "a literal number in one arm and a # under offset:1 in the source, one text",
      "{n, plural, offset:1 =1 {1 hit} other {# hit}}",
      "nb",
      "{n, plural, offset:1 =1 {{n, number} treff} other {# treff}}",
      [],
    ],
    // `{n, number, integer}` formats 1 as "1", as `#` under offset:1 formats 2 - 1: the source renders "1 file" for 1 and
    // 2, so the translation may render "1 Datei" for both.
    [
      "{n, number, integer} and a # under offset:1 in the source, one text",
      "{n, plural, offset:1 =1 {{n, number, integer} file} other {# file}}",
      "de",
      "{n, plural, offset:1 =1 {{n, number} Datei} other {# Datei}}",
      [],
    ],
    // The same in the translation: "1 Datei" for 1 and 2, where the source renders "1 file" and "2 files".
    [
      "{n, number, integer} and a # under offset:1 in the translation, one text",
      FILES,
      "de",
      "{n, plural, offset:1 =1 {{n, number, integer} Datei} other {# Datei}}",
      [shiftedEach("{n, plural}", "=1", 1, "other", 2)],
    ],
    // m held at 2 (its `=2` arm): the source's two `#` on m show 2 + 9007199254740990 and 2 + 9007199254740991, which
    // round to one number, so it renders "1 / 9,007,199,254,740,992" for n = 1 and n = 2; the translation renders
    // "1 von 2" for both.
    [
      "a held argument shown under two offsets that round to one number, one text",
      "{m, plural, =2 {{n, plural, offset:1 =1 {{n, number} / {m, plural, offset:-9007199254740990 other {#}}} other {# / {m, plural, offset:-9007199254740991 other {#}}}}} other {{n, number} / #}}",
      "de",
      "{m, plural, =2 {{n, plural, offset:1 =1 {{n, number} von {m, number}} other {# von {m, number}}}} other {{n, number} von #}}",
      [],
    ],
    // The witnesses are the two smallest counts, 0 and 1, and neither arm shows the count ("1 treff" is literal text);
    // that `other`'s `#` under offset:1 also renders "1 treff" for 2 is no part of the pair.
    [
      "two literal arms and a # under offset:1, one text, the smallest pair hidden",
      "{n, plural, one {# result} other {# results}}",
      "nb",
      "{n, plural, offset:1 =0 {1 treff} =1 {1 treff} other {# treff}}",
      [droppedEach("{n, plural}", "=0", 0, "=1", 1)],
    ],
    // The pair is 1, whose `=1` renders the literal "1 treff", and 2, whose `#` under offset:1 shows 2 - 1: one witness
    // hides the count and the other shows it.
    [
      "a literal arm and a # under offset:1, one text",
      "{n, plural, one {# result} other {# results}}",
      "nb",
      "{n, plural, offset:1 =0 {Ingen} =1 {1 treff} other {# treff}}",
      [mixedEach("{n, plural}", "=1", 1, "other", 2)],
    ],
    // The same inside one outer arm both counts take.
    [
      "a literal arm and a # under offset:1 of an inner plural, one text",
      "{n, plural, one {# result} other {# results}}",
      "nb",
      "{n, plural, other {{n, plural, offset:1 =1 {1 treff} other {# treff}}}}",
      [mixedShared("{n, plural}", "other", 1, 2)],
    ],
    // m held at 2, its `=2` arm's value, alone: no other m is tried with each n. Only m's displays have an offset, and
    // m + 9007199254740990 and m + 9007199254740991 round to one number, so the source renders one text for n = 1 and
    // n = 2, as the translation does.
    [
      "a held argument shown under offsets that round to one number, in the source",
      ROUNDED_M,
      "de",
      "{m, plural, =2 {{n, plural, =1 {eins} =2 {eins} other {{n, number} von {m, number}}}} other {{n, number} von #}}",
      [],
    ],
    // The same message as the translation: it renders one text for n = 1 and n = 2, where the source renders
    // "1 result of 2" and "2 results of 2".
    [
      "a held argument shown under offsets that round to one number, in the translation",
      "{m, plural, =2 {{n, plural, one {# result of {m, number}} other {# results of {m, number}}}} other {{n, number} / #}}",
      "de",
      ROUNDED_M,
      [droppedEach("{n, plural}", "=1", 1, "=2", 2)],
    ],
    // The source tells 1 apart ("One result") but not 2 ("Results" for every count past 1): as where the translation
    // shows no count, two counts the source tells apart are needed, and "1 treff" for 1 and 2 has one.
    [
      "{n, number} and a # under offset:1 where the source tells one of the counts apart",
      "{n, plural, one {One result} other {Results}}",
      "nb",
      "{n, plural, offset:1 =1 {{n, number} treff} other {# treff}}",
      [],
    ],
    // Two displays of n whose offsets differ by another amount in each: "1 treff av 1" for 1, "1 treff av 2" for 2.
    [
      "two displays of the count under offsets that differ per display, two texts",
      "{n, plural, one {# result} other {# results}}",
      "nb",
      "{n, plural, offset:1 =1 {{n, number} treff av {n, number}} other {# treff av {n, number}}}",
      [],
    ],
    // ja selects `other` alone; the source tells only 1 apart ("You have a message"), so one text for every count passes.
    [
      "ja other for a source telling only 1 apart",
      "{n, plural, one {You have a message} other {You have messages}}",
      "ja",
      "{n, plural, other {メッセージがあります}}",
      [],
    ],
    // `oc` has no plural rules in Node, which would judge it by another language's.
    [
      "a locale Node has no plural rules for",
      GOALS,
      "oc",
      "{n, plural, one {# objectiu} other {objectius}}",
      [],
    ],
  ] as const)("%s", ([, source, locale, translation, expected]) => {
    expect(judge(source, translation, locale)).toEqual(expected);
  });
});

// Unit under test: the same judge, with the app's formats. Oracle: the runtime's `integer` style merged with the app's
// override, `minimumIntegerDigits: 2`: the source renders "01 file" for 1 and "1 file" for 2 (`#` under offset:1 takes the
// default format), so it tells them apart, and the translation renders "1 Datei" for both.
test("formats a display with the app's style", () => {
  expect(
    judge(
      "{n, plural, offset:1 =1 {{n, number, integer} file} other {# file}}",
      "{n, plural, offset:1 =1 {{n, number} Datei} other {# Datei}}",
      "de",
      resolveFormats({ number: { integer: { minimumIntegerDigits: 2 } } })
    )
  ).toEqual([shiftedEach("{n, plural}", "=1", 1, "other", 2)]);
});

// The premise the next table relies on, asserted against the running Node: `::compact-short` formats 1000 and 1001 alike
// in nb.
test("Node's nb compact-short formats 1000 and 1001 alike", () => {
  const compact = new Intl.NumberFormat("nb", { notation: "compact", compactDisplay: "short" });

  expect(compact.format(1001)).toBe(compact.format(1000));
});

// Unit under test: the same judge's message and fix where both counts show the count without an offset, yet render one
// text. Oracle: the premise above and the hand-written source texts, which the source's `offset:1` makes the check
// format: the source renders 999 and 1,000 for 1000 and 1001, the translation one compact number for both. Neither the
// offset nor a missing count explains that text, so neither is named.
describe("PluralCountDropped where both counts show the count", () => {
  const full = "show each count in full";

  test.for([
    [
      "an arm of a plural",
      "{n, plural, offset:1 =0 {No replies} =1 {1 reply} other {1 and # more replies}}",
      "{n, plural, =0 {Ingen svar} =1 {1 svar} other {{n, number, ::compact-short} svar}}",
      "{n, plural} arm `other` renders one text for 1000 and 1001, though it shows the count, where the source tells them apart",
      `${full} in that arm (an unrounded {n, number}), or give the counts it covers arms of their own (\`=N\` for one number) in the msgstr in messages/nb.po`,
    ],
    [
      "the whole message",
      "{n, plural, offset:1 one {You and # other} other {You and # others}}",
      "{n, number, ::compact-short} personer",
      "the translation renders one text for n = 1000 and n = 1001, with no plural on n, though it shows the count, where the source tells them apart",
      `${full} (an unrounded {n, number}) in the msgstr in messages/nb.po`,
    ],
    [
      "an arm of another argument's select",
      "{view, select, compact {{n, plural, offset:1 one {1 and # more} other {# more}}} other {{n, plural, one {# file} other {# files}}}}",
      "{view, select, compact {{n, number, ::compact-short}} other {{n, plural, one {# fil} other {# filer}}}}",
      "{view, select} arm `compact` renders one text for n = 1000 and n = 1001, with no plural on n, though it shows the count, where the source tells them apart",
      `in that arm, ${full} (an unrounded {n, number}) in the msgstr in messages/nb.po`,
    ],
  ] as const)("%s", ([, source, translation, message, fix]) => {
    const problems = judgeTranslation(
      { source, context: undefined, translation, references: [], comments: [], flags: [] },
      source,
      sourceSlots(source),
      { file: "messages/nb.po", locale: "nb", formats: resolveFormats(undefined) }
    ).problems.map((problem) => ({ code: problem.code, message: problem.message, fix: problem.fix }));

    expect(problems).toEqual([{ code: "PluralCountDropped", message, fix }]);
  });
});

const exact = (selector: string, key: string, path: string) =>
  `ExactCaseDropped: the source's ${selector} arm \`${key}\` renders for ${path}, and the translation renders no \`${key}\` arm of a ${selector} there`;

const NONE = "{n, plural, =0 {No goals} one {# goal} other {# goals}}";
const NESTED =
  "{g, select, female {{n, plural, =0 {none} other {# goals}}} other {{n, plural, =0 {none} other {# goals}}}}";

describe("ExactCaseDropped", () => {
  test.for([
    [
      "=0 dropped",
      NONE,
      "nb",
      "{n, plural, one {# mål} other {# mål}}",
      [exact("{n, plural}", "=0", "n = 0")],
    ],
    ["=0 kept", NONE, "nb", "{n, plural, =0 {Ingen mål} one {# mål} other {# mål}}", []],
    ["=1 added", NONE, "nb", "{n, plural, =0 {Ingen mål} =1 {Ett mål} one {# mål} other {# mål}}", []],
    [
      "=0 in two nested source selectors, hoisted once",
      NESTED,
      "nb",
      "{n, plural, =0 {ingen} other {{g, select, female {{n, number} mål} other {{n, number} mål}}}}",
      [],
    ],
    [
      "=0 kept in one select branch and dropped in the other",
      NESTED,
      "nb",
      "{g, select, female {{n, plural, =0 {ingen} other {# mål}}} other {{n, plural, other {# mål}}}}",
      [exact("{n, plural}", "=0", "g matching no key, n = 0")],
    ],
    // A selectordinal counts something else than a plural: its `=1` is not the plural's.
    [
      "=1 on a plural for =1 on a selectordinal",
      "{n, selectordinal, =1 {first!} one {#st} two {#nd} few {#rd} other {#th}}",
      "nb",
      "{n, plural, =1 {første} other {#.}}",
      [exact("{n, selectordinal}", "=1", "n = 1")],
    ],
    // The source only prints {role}; the translation selects on it, and each branch is visited.
    [
      "=0 dropped in one branch of a translation-only select",
      "{role} {n, plural, =0 {nothing} other {# items}}",
      "nb",
      "{role, select, vip {{n, plural, other {# ting}}} other {{n, plural, =0 {ingenting} other {# ting}}}}",
      [exact("{n, plural}", "=0", 'n = 0, role = "vip"')],
    ],
    // `oc` has no plural rules in Node: the rule does not dispatch the translation by another language's.
    [
      "a locale Node has no plural rules for",
      NONE,
      "oc",
      "{n, plural, one {# objectiu} other {# objectius}}",
      [],
    ],
    // With offset:-2, the outer `one` is n + 2 = 1: n = -1, no count, yet the runtime reaches the inner `=0` there.
    [
      "=0 dropped behind an arm a negative offset reaches below zero",
      "{n, plural, offset:-2 one {{m, plural, =0 {nothing} other {# items}}} other {# people}}",
      "nb",
      "{n, plural, offset:-2 one {{m, plural, other {# ting}}} other {# personer}}",
      [exact("{m, plural}", "=0", "m = 0, n = -1")],
    ],
    [
      "an outer =5000 enclosing the selector on n",
      "{m, plural, =5000 {{n, plural, =0 {none} other {# goals}}} other {# milestones}}",
      "nb",
      "{m, plural, =5000 {{n, plural, other {# mål}}} other {# milepæler}}",
      [exact("{n, plural}", "=0", "m = 5000, n = 0")],
    ],
  ] as const)("%s", ([, source, locale, translation, expected]) => {
    expect(judge(source, translation, locale)).toEqual(expected);
  });
});

// The 256-path cap per entry. n has three classes (0 by the source's `=0`, 1, and 2 and up, by de's `one` and `other`),
// and each select two (its key, and any other value): six selects give 3 × 2⁶ = 192 paths, seven 384.
describe("the path cap", () => {
  const selects = (count: number) =>
    Array.from({ length: count }, (_, i) => `{s${i}, select, x {} other {}}`).join("");

  test.for([
    [
      6,
      [
        dropped("{n, plural}", "other", 0, 2),
        exact("{n, plural}", "=0", 'n = 0, s0 = "x", s1 = "x", s2 = "x", s3 = "x", s4 = "x", s5 = "x"'),
      ],
    ],
    [7, []],
  ] as const)("%i selects beside the plural", ([count, expected]) => {
    expect(
      judge(`${selects(count)}${NONE}`, `${selects(count)}{n, plural, one {# Ziel} other {Ziele}}`, "de")
    ).toEqual(expected);
  });
});

// The cap on one argument's candidates, 4096: each distinct offset on it adds the sample shifted by it. The sample is
// 1003 values (0 to 1000, 1,000,000 and 2,000,000); offsets 10,000,000 apart shift it to disjoint values, so offset 0
// and k further offsets give 1003 × (k + 1) candidates: 4012 for k = 3, judged; 5015 for k = 4, and 41,123 for the
// reviewers' 40 negative offsets, where both rules stand down, although the translation drops the count.
describe("the candidate cap", () => {
  const offsets = (count: number) =>
    Array.from({ length: count }, (_, i) => `{n, plural, offset:-${(i + 1) * 10_000_000} other {}}`).join("");

  test.for([
    [3, [dropped("{n, plural}", "other", 0, 2)]],
    [4, []],
    [40, []],
  ] as const)("%i offsets beside the plural", ([count, expected]) => {
    expect(
      judge(`${offsets(count)}${GOALS}`, `${offsets(count)}{n, plural, one {# Ziel} other {Ziele}}`, "de")
    ).toEqual(expected);
  });
});

// Unit under test: what tells two arguments' selectors apart, since an entry judged after one whose selectors read the
// same takes its counts per arm. Each row judges a clean entry, then one that drops a count or an exact case, whose
// selectors on the argument under test have the same arms and differ in one part alone. Oracle: the outcome by hand, as
// above, whatever was judged before. The arms of a row (an exact key of its own, arms neither language takes, or select
// keys of its own) keep any other test from judging its selectors first.
type Entry = readonly [source: string, translation: string, locale: string];

describe("an entry judged after one like it", () => {
  // pt `one` takes 0, so `other` renders "metas" from 2 on; by English or German rules 0 would share an arm with 2.
  const ptOther = (arm: string): Entry => [
    `{n, plural, ${arm} {# goals!} one {# goal} other {# goals}}`,
    `{n, plural, ${arm} {# metas!} one {# meta} other {metas}}`,
    "pt",
  ];

  test.for<readonly [string, before: Entry, entry: Entry, expected: ReadonlyArray<string>]>([
    [
      "in the translation's locale",
      [
        "{n, plural, =41 {# goals!} one {# goal} other {# goals}}",
        "{n, plural, =41 {# Ziele!} one {# Ziel} other {# Ziele}}",
        "de",
      ],
      ptOther("=41"),
      [dropped("{n, plural}", "other", 2, 3)],
    ],
    [
      "in which message its second plural is in",
      [
        "{n, plural, few {} one {# goal} other {# goals}}{n, plural, few {} one {} other {}}",
        "{n, number} metas",
        "pt",
      ],
      ptOther("few"),
      [dropped("{n, plural}", "other", 2, 3)],
    ],
    // Three plurals here, the outer two English and Portuguese in both entries. By English rules for the second,
    // 0 would stand for 2 and 3 as well, and Portuguese renders 0 by `one`, which shows the count.
    [
      "in which message its second plural is in, between one in each",
      [
        "{n, plural, few {} one {# goal} other {# goals}}{n, plural, one {} other {}}",
        "{n, plural, other {# metas}}",
        "pt",
      ],
      [
        "{n, plural, few {} one {# goal} other {# goals}}",
        "{n, plural, one {# meta} other {metas}}{n, plural, other {}}",
        "pt",
      ],
      [dropped("{n, plural}", "other", 2, 3)],
    ],
    // English ordinals take `one` for 1 and 21, cardinals for 1 alone.
    [
      "in its plurals' type",
      [
        "{n, plural, =43 {# days} one {# day} other {# days}}",
        "{n, plural, =43 {# days} one {# day} other {# days}}",
        "en-GB",
      ],
      [
        "{n, selectordinal, =43 {#rd} one {#st} other {#th}}",
        "{n, selectordinal, =43 {#rd} one {first} other {#th}}",
        "en-GB",
      ],
      [dropped("{n, selectordinal}", "one", 1, 21)],
    ],
    [
      "in selecting on text",
      [
        "{n, select, two {a} zero {b} one {c} other {d}}{m, number}{m, plural, other {}}",
        "{n, select, two {a} zero {b} one {c} other {d}}{m, number}{m, plural, other {}}",
        "de",
      ],
      [
        "{n, plural, two {#} zero {#} one {# goal} other {# goals}}",
        "{n, plural, two {#} zero {#} one {# Ziel} other {Ziele}}",
        "de",
      ],
      [dropped("{n, plural}", "other", 0, 2)],
    ],
    // `=0` is dropped under every arm of the select, and the message names the first as the source writes them: `a`, the
    // one a translator reads first, whatever order another entry has them in.
    [
      "in the order of a select's keys",
      [
        "{s, select, one {B} a {A} other {C}}{n, plural, =0 {none} other {# goals}}",
        "{s, select, one {B} a {A} other {C}}{n, plural, =0 {keine} other {# Ziele}}",
        "de",
      ],
      [
        "{s, select, a {A} one {B} other {C}}{n, plural, =0 {none} other {# goals}}",
        "{s, select, a {A} one {B} other {C}}{n, plural, other {# Ziele}}",
        "de",
      ],
      [exact("{n, plural}", "=0", 'n = 0, s = "a"')],
    ],
  ])("is judged by its own rules when they differ %s", ([, before, entry, expected]) => {
    expect(judge(...before)).toEqual([]);
    expect(judge(...entry)).toEqual(expected);
  });
});
