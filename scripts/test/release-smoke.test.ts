// The publish job's smoke check fails closed: each archive below breaks one check's contract, and the check must
// refuse it, naming that check, so the release engine uploads nothing. The archives are small stand-ins with no
// dependencies, which install from the tarball alone; the real archive passing every check is the publish job's own
// run (CONTRIBUTING.md, Releases).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { SmokeCheckFailed, smokeCheckArchive } from "../release-smoke.ts";

const ROOT = resolve(import.meta.dirname, "../..");

// `/po`'s declarations of both import forms, each a `Catalog` unless the case widens that one form to `any` (an
// untyped shorthand declaration), the other left intact so only the widened form can fail the check.
function poDeclarations(widened: { readonly compiled?: "any"; readonly source?: "any" }): string {
  const declare = (pattern: string, form: "any" | undefined): ReadonlyArray<string> =>
    form === "any"
      ? [`declare module "${pattern}";`]
      : [
          `declare module "${pattern}" {`,
          '  import type { Catalog } from "@elmeragroup/intl/core";',
          "  const catalog: Catalog;",
          "  export default catalog;",
          "}",
        ];

  return [...declare("*.po", widened.compiled), ...declare("*.po?source", widened.source), ""].join("\n");
}

// A loadable Next plugin, a bin that runs `extract` and writes the catalog, a `/core` with its Catalog type and the
// `/po` declarations of *.po imports: an archive of these passes every check, and each case replaces one with a broken
// file or drops it.
const WORKING_FILES = {
  "dist/core.js": "export {};\n",
  "dist/core.d.ts": "export type Catalog = { readonly [key: string]: string };\n",
  "po.d.ts": poDeclarations({}),
  "dist/react.js": "export {};\n",
  "dist/react-server.js": "export {};\n",
  "dist/tools/next.js": "export function withIntl(config) { return config; }\n",
  "tools/bin/elmera-intl.js": [
    "#!/usr/bin/env node",
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'mkdirSync("messages", { recursive: true });',
    'writeFileSync("messages/nb.po", "");',
    "",
  ].join("\n"),
} satisfies Readonly<Record<string, string>>;

// The archive's manifest: the shape of packages/intl/package.json, the source condition included, which the check must
// not resolve (its targets are never shipped).
const MANIFEST = {
  name: "@elmeragroup/intl",
  version: "0.0.1-canary.0",
  type: "module",
  bin: { "elmera-intl": "./tools/bin/elmera-intl.js" },
  exports: {
    "./core": { "elmera-source": "./src/core.ts", types: "./dist/core.d.ts", import: "./dist/core.js" },
    "./react": {
      "react-server": { "elmera-source": "./src/react-server.tsx", import: "./dist/react-server.js" },
      "elmera-source": "./src/react.tsx",
      import: "./dist/react.js",
    },
    "./next/plugin": { "elmera-source": "./tools/src/next.ts", default: "./dist/tools/next.js" },
    "./po": { types: "./po.d.ts" },
  },
};

// An `exports` value: a target, or conditions each naming one.
type ExportTargets = string | { readonly [condition: string]: ExportTargets };

// A tarball as `pnpm pack` lays one out (everything under `package/`), from the working files with `files` applied and
// the manifest with `exports` added or replaced.
function archive(
  files: Readonly<Record<string, string | undefined>>,
  exports: Readonly<Record<string, ExportTargets>> = {}
): string {
  const scratch = mkdtempSync(join(tmpdir(), "intl-release-smoke-test-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const contents = new Map<string, string | undefined>([
    ...Object.entries(WORKING_FILES),
    ...Object.entries(files),
    ["package.json", `${JSON.stringify({ ...MANIFEST, exports: { ...MANIFEST.exports, ...exports } })}\n`],
  ]);

  for (const [path, text] of contents) {
    if (text !== undefined) {
      const file = join(scratch, "package", path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text, { mode: 0o755 });
    }
  }

  const tarball = join(scratch, "archive.tgz");
  execFileSync("tar", ["-czf", tarball, "-C", scratch, "package"]);

  return tarball;
}

// The check the smoke check names when it refuses the archive, or "accepted".
function outcome(tarball: string): SmokeCheckFailed["check"] | "accepted" {
  try {
    smokeCheckArchive(tarball, ROOT);
  } catch (error) {
    if (error instanceof SmokeCheckFailed) {
      return error.check;
    }

    throw error;
  }

  return "accepted";
}

// Each case runs a synchronous chain of child processes. A runner timer cannot interrupt execFileSync,
// only reject a completed check for elapsed time. The enclosing CI job guards a stuck child.
describe("smokeCheckArchive", { timeout: 0 }, () => {
  // The stand-in passes, so each refusal below is the broken file's doing.
  it("accepts the working stand-in", () => {
    expect(outcome(archive({}))).toBe("accepted");
  });

  it.each<{
    readonly broken: string;
    readonly files: Readonly<Record<string, string | undefined>>;
    readonly exports?: Readonly<Record<string, ExportTargets>>;
    readonly check: SmokeCheckFailed["check"];
  }>([
    { broken: "a missing import target", files: { "dist/core.js": undefined }, check: "exports" },
    {
      broken: "a missing target under a nested condition (react-server)",
      files: { "dist/react-server.js": undefined },
      check: "exports",
    },
    { broken: "a missing bin target", files: { "tools/bin/elmera-intl.js": undefined }, check: "exports" },
    {
      broken: "an import target without ./ (dist/start.js)",
      exports: { "./start": { import: "dist/start.js" } },
      files: { "dist/start.js": "export {};\n" },
      check: "exports",
    },
    {
      broken: "a directory as an import target",
      exports: { "./start": { import: "./dist/tools" } },
      files: {},
      check: "exports",
    },
    {
      broken: "a target Node normalizes to a file (./dist/./react.js)",
      exports: { "./start": { import: "./dist/./react.js" } },
      files: {},
      check: "exports",
    },
    {
      broken: "a target with a trailing slash (./dist/react.js/)",
      exports: { "./start": { import: "./dist/react.js/" } },
      files: {},
      check: "exports",
    },
    {
      broken: "a target through a .. segment (./dist/../dist/react.js)",
      exports: { "./start": { import: "./dist/../dist/react.js" } },
      files: {},
      check: "exports",
    },
    {
      broken: "a target through an encoded node_modules segment (./%4Eode_modules/x.js)",
      exports: { "./start": { import: "./%4Eode_modules/x.js" } },
      files: { "%4Eode_modules/x.js": "export {};\n" },
      check: "exports",
    },
    {
      // Node reads a target as a URL, so it loads `dist/with space.js`, which the archive does not ship.
      broken: "an escaped target shipped only under its literal name (./dist/with%20space.js)",
      exports: { "./start": { import: "./dist/with%20space.js" } },
      files: { "dist/with%20space.js": "export {};\n" },
      check: "exports",
    },
    {
      broken: "a subpath whose only target is the source condition's",
      exports: { "./react": { "elmera-source": "./src/react.tsx" } },
      files: {},
      check: "exports",
    },
    {
      broken: "a Next plugin that throws on require",
      files: { "dist/tools/next.js": 'throw new Error("broken");\n' },
      check: "next-plugin",
    },
    {
      broken: "a Next plugin without withIntl",
      files: { "dist/tools/next.js": "export const other = 1;\n" },
      check: "next-plugin",
    },
    {
      broken: "a bin that exits non-zero",
      files: { "tools/bin/elmera-intl.js": "#!/usr/bin/env node\nprocess.exit(2);\n" },
      check: "bin",
    },
    {
      broken: "a bin that writes no catalog",
      files: { "tools/bin/elmera-intl.js": "#!/usr/bin/env node\n" },
      check: "bin",
    },
    {
      broken: "a bin that writes its catalog as a directory",
      files: {
        "tools/bin/elmera-intl.js": [
          "#!/usr/bin/env node",
          'import { mkdirSync } from "node:fs";',
          'mkdirSync("messages/nb.po", { recursive: true });',
          "",
        ].join("\n"),
      },
      check: "bin",
    },
    {
      broken: "/po declarations that declare no *.po module",
      files: { "po.d.ts": "export {};\n" },
      check: "po-types",
    },
    {
      broken: "/po declarations that make *.po imports any",
      files: { "po.d.ts": poDeclarations({ compiled: "any" }) },
      check: "po-types",
    },
    {
      broken: "/po declarations that make *.po?source imports any",
      files: { "po.d.ts": poDeclarations({ source: "any" }) },
      check: "po-types",
    },
  ])("refuses an archive with $broken at the $check check", ({ files, exports, check }) => {
    expect(outcome(archive(files, exports))).toBe(check);
  });
});
