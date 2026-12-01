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

// A loadable Next plugin, a bin that runs `extract` and writes the catalog, a `/core` with its Catalog type and the
// `/po` declarations of *.po imports: an archive of these passes every check, and each case replaces one with a broken
// file or drops it.
const WORKING_FILES = {
  "dist/core.js": "export {};\n",
  "dist/core.d.ts": "export type Catalog = { readonly [key: string]: string };\n",
  "po.d.ts": [
    'declare module "*.po" {',
    '  import type { Catalog } from "@elmeragroup/intl/core";',
    "  const catalog: Catalog;",
    "  export default catalog;",
    "}",
    'declare module "*.po?source" {',
    '  import type { Catalog } from "@elmeragroup/intl/core";',
    "  const catalog: Catalog;",
    "  export default catalog;",
    "}",
    "",
  ].join("\n"),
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

// A tarball as `pnpm pack` lays one out (everything under `package/`), from the working files with `files` applied and
// the manifest with `exports` added.
function archive(
  files: Readonly<Record<string, string | undefined>>,
  exports: Readonly<Record<string, { readonly import: string }>> = {}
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

describe("smokeCheckArchive", () => {
  // The stand-in passes, so each refusal below is the broken file's doing.
  it("accepts the working stand-in", () => {
    expect(outcome(archive({}))).toBe("accepted");
  });

  it.each([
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
      broken: "/po declarations that declare no *.po module",
      files: { "po.d.ts": "export {};\n" },
      check: "po-types",
    },
    {
      broken: "/po declarations that make *.po imports any",
      files: { "po.d.ts": 'declare module "*.po";\n' },
      check: "po-types",
    },
  ] as const)("refuses an archive with $broken at the $check check", ({ files, exports, check }) => {
    expect(outcome(archive(files, exports))).toBe(check);
  });
});
