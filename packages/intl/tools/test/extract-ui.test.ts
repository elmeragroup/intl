import { describe, expect, it } from "vitest";

import { extractMessages } from "../src/extract";
import { PKG } from "./extract-expectations";
import { failure, keys } from "./extract-outcome";

const preUi = `import * as Schema from "effect/Schema";\nimport * as Component from "effect/ui/Component";\nimport { IntlConfigSchema, IntlKey, IntlProvider, intlOf } from "${PKG}/ui";\n`;
// A reader of the provider's config, as the README writes it, with a view given as `view`.
const reader = (view: string) =>
  `export const Greeting = Component.define({ name: "Greeting", props: Schema.Struct({ name: Schema.String }), model: Schema.Null, message: Schema.Never, reads: { intl: IntlKey } }).make({ init: () => null, update: ($) => $.model, view: ${view} });`;
// The failure of a `/ui` data export used other than as it is passed.
const MISUSED = (name: string) =>
  `\`${name}\` is read, stored or exported; only call it, pass it to a call or give it as a property's value, as it is`;
// The failure of a `/ui` data export imported under another name.
const RENAMED = (local: string, exported: string) =>
  `\`${local}\` is \`${exported}\` from the intl package under another name, which hides its uses; import it as \`${exported}\``;
// The failure of a package binding (or a bound t) passed as a value.
const PASSED = (name: string) =>
  `\`${name}\` is passed or stored; call it with a literal message where it is used`;

// Unit under test: extraction of `@elmeragroup/intl/ui` (README, effect/ui section). Oracle: the keys each documented
// form must produce, and the failure every other use of the integration's exports must report, written out per case:
// only `intlOf` makes a translator, and `IntlKey`, `IntlConfigSchema` and `IntlProvider` are data a reader may pass as
// they are, by their own imported names, never through a member, an alias or a namespace.
describe("the effect/ui integration", () => {
  it.each([
    [
      "a reader's { t } destructured from intlOf(h.reads.intl)",
      reader(
        `(h) => { const { t } = intlOf(h.reads.intl); return h.p(t("Hi {name}", { name: h.props.name })); }`
      ),
      ["Hi {name}"],
    ],
    [
      "intlOf(…).t in the root's head, with the config schema in its props",
      `export const App = Component.define({ name: "App", props: Schema.Struct({ intl: IntlConfigSchema }), model: Schema.Null, message: Schema.Never }).make({ init: () => null, update: ($) => $.model, head: ({ props }) => [intlOf(props.intl).t("Customer portal")] });`,
      ["Customer portal"],
    ],
    [
      "the provider called in a view around a reader",
      `export const view = (h, intl) => IntlProvider(h, { props: intl, view: () => Greeting(h, {}) });`,
      [],
    ],
    [
      "the provider awaited, then called",
      `export const view = async (h, intl) => (await IntlProvider)(h, { props: intl, view: () => null });`,
      [],
    ],
    [
      "a renamed type-only import, which the compiler erases",
      `import type { IntlConfigSchema as WireConfig } from "${PKG}/ui";\nimport { type IntlKey as Key } from "${PKG}/ui";\nexport type Decoded = typeof WireConfig.Type | typeof Key;`,
      [],
    ],
    [
      "a type-only namespace import, which the compiler erases",
      `import type * as Ui from "${PKG}/ui";\nexport type Decoded = typeof Ui.IntlConfigSchema.Type;`,
      [],
    ],
    [
      "a scene's .shared(IntlKey, config)",
      `export const shared = (scene, config) => scene.shared(IntlKey, config);`,
      [],
    ],
  ] as const)("follows %s", (_label, code, expected) => {
    expect(keys(preUi + code, "ui.ts")).toEqual(expected);
  });

  it.each([
    [
      "a member read on IntlProvider",
      `export const shares = IntlProvider.definition.shares;`,
      MISUSED("IntlProvider"),
    ],
    [
      "a renamed import",
      `import { IntlKey as Key } from "${PKG}/ui";\nexport const reads = { intl: Key };`,
      RENAMED("Key", "IntlKey"),
    ],
    [
      "a renamed import never used",
      `import { IntlProvider as P } from "${PKG}/ui";\nexport const x = 1;`,
      RENAMED("P", "IntlProvider"),
    ],
    [
      "a destructuring assignment's target",
      `export const read = (reads) => {\n  ({ intl: IntlKey } = reads);\n};`,
      MISUSED("IntlKey"),
    ],
    [
      "a renamed provider called",
      `import { IntlProvider as UiProvider } from "${PKG}/ui";\nexport const view = (h, intl) => UiProvider(h, { props: intl, view: () => null });`,
      RENAMED("UiProvider", "IntlProvider"),
    ],
    [
      "a renamed schema's .from",
      `import { IntlConfigSchema as LocalConfig } from "${PKG}/ui";\nexport const from = LocalConfig.from;`,
      RENAMED("LocalConfig", "IntlConfigSchema"),
    ],
    ["a re-export", `export { IntlKey };`, MISUSED("IntlKey")],
    ["a default export", `export default IntlProvider;`, MISUSED("IntlProvider")],
    [
      "a member read through await",
      `export const f = async () => (await IntlProvider).definition;`,
      MISUSED("IntlProvider"),
    ],
    ["a .from member read", `export const from = IntlConfigSchema.from;`, MISUSED("IntlConfigSchema")],
    ["a spread", `export const copy = { ...IntlProvider };`, MISUSED("IntlProvider")],
    ["a computed key", `export const byKey = { [IntlKey]: 1 };`, MISUSED("IntlKey")],
    ["an array element", `export const keys = [IntlKey];`, MISUSED("IntlKey")],
    ["an assignment", `let key;\nkey = IntlKey;\nexport { key };`, MISUSED("IntlKey")],
    [
      "an alias",
      `const Key = IntlKey;\nexport const reads = { intl: Key };`,
      "aliasing `IntlKey` from the intl package hides its call sites; use the import directly",
    ],
    [
      "a namespace import",
      `import * as Ui from "${PKG}/ui";\nexport const reads = { intl: Ui.IntlKey };`,
      "`import * as` the intl package is not extractable; use named imports",
    ],
    [
      "a namespace import never used",
      `import * as Ui from "${PKG}/ui";\nexport const x = 1;`,
      "`import * as` the intl package is not extractable; use named imports",
    ],
    [
      "a t from intlOf passed to a helper",
      reader(`(h) => { const { t } = intlOf(h.reads.intl); return h.p(label(t)); }`),
      PASSED("t"),
    ],
  ] as const)("rejects %s", (_label, code, expected) => {
    expect(failure(preUi + code)).toContain(expected);
  });
  // Oracle: ECMAScript's line terminators (LineTerminatorSequence): a lone CR and U+2028 each end line 1, so the
  // specifier is on line 2 at column 9, after "import { ", where an editor shows it and `check` reports it.
  it.each([
    ["a lone CR", "\r"],
    ["U+2028", "\u2028"],
  ] as const)("places a renamed import after %s on the next line", (_label, terminator) => {
    const outcome = extractMessages(
      "ui.ts",
      `// note${terminator}import { IntlKey as Key } from "${PKG}/ui";\nexport const x = 1;`
    );

    expect(outcome._tag === "Failed" ? outcome.failures.map((f) => f.position) : outcome).toEqual([
      { line: 2, column: 9 },
    ]);
  });
  // The exemption is `/ui`'s: `/react`'s provider, under the same name, stays a package binding that is only called.
  it("rejects /react's IntlProvider given as a property's value", () => {
    expect(
      failure(
        `import { IntlProvider } from "${PKG}/react";\nexport const providers = { provider: IntlProvider };`
      )
    ).toContain(PASSED("IntlProvider"));
  });
});
