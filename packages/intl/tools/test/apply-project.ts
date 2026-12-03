// The shared fixture of the `apply` tests (`apply.test.ts`, `apply-input.test.ts`, `apply-writes.test.ts`): a project
// declaring four messages, the in-process CLI with its standard input and catalog writes held by the test (which the
// other commands' tests run too), and the patches and catalogs written out by hand.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { expect, test } from "vitest";

import type { CatalogFileSystem } from "../src/catalog-files";
import { CatalogFiles } from "../src/catalog-files";
import { cliProgram, exitCodeOf } from "../src/cli-run";
import type { NodePlatformServices } from "../src/project-services";
import { projectServices } from "../src/project-services";
import { Reporter } from "../src/reporter";
import { CatalogSync } from "../src/watch";
import { FileEvents } from "../src/watch-trees";
import type { Project } from "./project-fixture";
import { openProject } from "./project-fixture";

/**
 * One source file declaring four messages. `ja` selects only the `other` plural category, so an English `one` arm is
 * a category it never selects.
 */
export const CONFIG = {
  include: ["src/**/*.tsx"],
  catalogs: "messages/{locale}.po",
  locales: ["nb", "ja", "en"],
};
/** The plural message the fixture declares. */
export const PLURAL = "{n, plural, one {# item} other {# items}}";
/** The fixture's one source file, its first message `hello`. */
export const page = (hello: string) => `import { useT } from "@elmeragroup/intl/react";
export function Page({ name, n }: { name: string; n: number }) {
  const t = useT();
  return [t(${JSON.stringify(hello)}, { name }), t("Order {id}", { id: "1" }), t("OK"), t(${JSON.stringify(PLURAL)}, { n })];
}
`;

/**
 * Wire keys, as the runtime's `hashKey(keyOf(source))` gives them (`Order {id}`'s as cli.test.ts pins it), written
 * down once.
 */
export const HELLO = "iyu33mo";
/** `Order {id}`'s wire key. */
export const ORDER = "0yj642b";
/** `OK`'s wire key. */
export const OK = "ual5uhc";
/** The plural's wire key. */
export const COUNT = "935497j";
/**
 * Bases, each sha256 of `[context, msgid, msgstr, [flags]]` as JSON, base64url, first 8 characters, computed apart from
 * the code under test (`node -e` over node:crypto): `[null,"Order {id}","Ordre",[]]` (the one the to-do list's tests
 * pin), `[null,"Order {id}","Ordre {id}",[]]` and `[null,"Hello {name}","",[]]`.
 */
export const BASIS_ORDRE = "Nv6Nt5Ig";
/** The basis of `Order {id}` holding `Ordre {id}`. */
export const BASIS_ORDRE_ID = "pcw3ot2N";
/** The basis of `Hello {name}` holding no translation. */
export const BASIS_HELLO_EMPTY = "kSf7InA7";

/** The header `extract` writes for a locale. */
export const HEADER = (locale: string) => `msgid ""
msgstr ""
"Content-Type: text/plain; charset=utf-8\\n"
"Content-Transfer-Encoding: 8bit\\n"
"Language: ${locale}\\n"
"X-Elmera-Serializer: 1\\n"
`;

/**
 * Each test owns its project (see `Project`).
 */
export const it = test.extend("project", ({ task }, { onCleanup }) => {
  const { project, close } = openProject("elmera-intl-apply-", task.timeout);
  onCleanup(close);
  project.write("elmera-intl.json", JSON.stringify(CONFIG));
  project.write("src/page.tsx", page("Hello {name}"));

  return project;
});

/** What one run printed, and its exit code. */
export type CliRun = { readonly code: number; readonly stdout: string; readonly stderr: string };

/**
 * What a run reads on standard input: its chunks of bytes, and the catalog writes it runs and the file system under its
 * reads, when a test holds them.
 */
export type RunOptions = {
  readonly stdin?: ReadonlyArray<Uint8Array>;
  readonly files?: CatalogFileSystem;
  readonly platform?: Layer.Layer<NodePlatformServices>;
};

/**
 * `cliProgram` in-process, its exit read as the executable reads it, standard input the given chunks; a crash
 * rejects with the thrown Error.
 */
export async function cli(
  project: Project,
  args: ReadonlyArray<string>,
  options: RunOptions = {}
): Promise<CliRun> {
  let stdout = "";
  let stderr = "";
  const io = Reporter.layer({
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  // @effect-diagnostics-next-line unstableApiUsage:off -- the executable reads standard input through Stdio, so a test stands its own in through Stdio's test layer
  const stdio = Stdio.layerTest({ stdin: Stream.fromIterable(options.stdin ?? []) });
  const exit = await project.within(
    Effect.runPromiseExit(
      cliProgram(args, { cwd: project.root }).pipe(
        Effect.provide([
          stdio,
          io,
          Layer.provideMerge(
            CatalogSync.layer(),
            projectServices(CatalogFiles.layer(options.files), options.platform)
          ),
          FileEvents.layer(),
        ])
      )
    ),
    `elmera-intl ${args.join(" ")}`
  );

  if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) {
    throw Cause.squash(exit.cause);
  }

  return { code: exitCodeOf(exit), stdout, stderr };
}

/** A text's UTF-8 bytes. */
export const utf8 = (text: string) => new TextEncoder().encode(text);

/**
 * `apply --json` of a patch piped in whole: the exit code and the parsed document; nothing on stderr.
 */
export async function apply(
  project: Project,
  patch: string,
  options: Omit<RunOptions, "stdin"> = {}
): Promise<{ code: number; document: unknown }> {
  const { code, stdout, stderr } = await cli(project, ["apply", "--json"], {
    ...options,
    stdin: [utf8(patch)],
  });
  expect(stderr).toBe("");

  return { code, document: JSON.parse(stdout) };
}

/** A patch value as JSON writes it: a fill, a repair, or an intentional identical. */
export type PatchJson =
  | string
  | { readonly text: string; readonly basis: string }
  | { readonly same: true; readonly basis?: string };

/** A patch as JSON reads it. */
export const patchOf = (locale: string, translations: Readonly<Record<string, PatchJson>>) => ({
  schemaVersion: 1,
  locale,
  translations,
});

/**
 * A patch's text, as an agent writes it.
 */
export const patchText = (locale: string, translations: Readonly<Record<string, PatchJson>>) =>
  JSON.stringify(patchOf(locale, translations));

/**
 * Sets the msgstr of the entry whose msgid line is `msgid` in the locale's catalog, as a translator would.
 */
export function translate(project: Project, locale: string, msgid: string, msgstr: string, from = ""): void {
  const path = `messages/${locale}.po`;
  const before = `msgid ${JSON.stringify(msgid)}\nmsgstr ${JSON.stringify(from)}`;
  const po = project.read(path);
  expect(po).toContain(before);
  project.write(path, po.replace(before, `msgid ${JSON.stringify(msgid)}\nmsgstr ${JSON.stringify(msgstr)}`));
}

/**
 * nb's catalog as extract writes it (entries sorted by msgid, in code-point order), with these msgstrs and flags.
 */
export const nbCatalog = (msgstr: {
  readonly hello: string;
  readonly ok: string;
  readonly okFlags?: string;
  readonly order: string;
  readonly count: string;
}) => `${HEADER("nb")}
#: src/page.tsx
msgid "Hello {name}"
msgstr ${JSON.stringify(msgstr.hello)}

#: src/page.tsx
${msgstr.okFlags === undefined ? "" : `#, ${msgstr.okFlags}\n`}msgid "OK"
msgstr ${JSON.stringify(msgstr.ok)}

#: src/page.tsx
msgid "Order {id}"
msgstr ${JSON.stringify(msgstr.order)}

#: src/page.tsx
msgid ${JSON.stringify(PLURAL)}
msgstr ${JSON.stringify(msgstr.count)}
`;

/**
 * The fix every PatchInvalid names, written out by hand.
 */
export const PATCH_FIX =
  'write the patch as { "schemaVersion": 1, "locale": "nb", "translations": { "<wire key>": "<text>" | { "text": "<text>", "basis": "<basis>" } | { "same": true } } }; `elmera-intl explain agents` describes it';

/** The EntryUnknown problem a wire key no nb entry has gets. */
export const unknownProblem = (wire: string) => ({
  code: "EntryUnknown",
  message: `no entry in messages/nb.po has wire key "${wire}"`,
  fix: "rerun `elmera-intl todo --locale nb --json`, and name each entry by a wire key it lists",
  file: "messages/nb.po",
  locale: "nb",
});
