import { join, resolve } from "node:path";
import { parseSync, Visitor } from "oxc-parser";

// A `/// <reference … />` directive, as a line comment's text, and each of its attributes, in any order, either quote:
// its `types` and `path` name what the compiler loads, whatever else (`preserve`) stands beside them.
const REFERENCE = /^\/\s*<reference\b(?<attributes>[^>]*)>/u;
const ATTRIBUTE = /(?<name>[\w-]+)\s*=\s*(?<quote>["'])(?<value>.*?)\k<quote>/gu;

// A directive's attribute values of one name: `types` names a package, as an import does; `path` a file relative to the
// one it stands in, with or without `./` (`path="missing.d.ts"`).
function referencesOf(comment: string, attribute: "types" | "path"): ReadonlyArray<string> {
  const attributes = REFERENCE.exec(comment)?.groups?.attributes ?? "";

  return [...attributes.matchAll(ATTRIBUTE)].flatMap(({ groups }) =>
    groups?.name === attribute ? (groups.value ?? []) : []
  );
}

// What a declaration file names, as the compiler follows it. `specifiers`: every module specifier, imports and
// re-exports, `import X = require("…")`, `import("…")` types, those in an ambient `declare module` block (`/po`), the
// module a `declare module "…"` names (an augmentation reaches into it), and `/// <reference types>`; `paths`: each
// `/// <reference path>`, a file. Either quote. A parser reads them, so an import in a comment, such as a JSDoc example,
// is none.
type Named = { readonly specifiers: ReadonlyArray<string>; readonly paths: ReadonlyArray<string> };

/** Read module names and file references from one declaration using the compiler’s literal values. */
export function specifiersOf(file: string, text: string): Named {
  const { program, comments, errors } = parseSync(file, text);
  if (errors.length > 0) {
    throw new Error(`${file}: ${errors.map(({ message }) => message).join("\n")}`);
  }
  const lineComments = comments.flatMap(({ type, value }) => (type === "Line" ? [value] : []));
  const specifiers = lineComments.flatMap((comment) => referencesOf(comment, "types"));
  const record = (source: { readonly value: string } | null): void => {
    if (source !== null) {
      specifiers.push(source.value);
    }
  };
  new Visitor({
    ImportDeclaration: (node) => record(node.source),
    ExportNamedDeclaration: (node) => record(node.source),
    ExportAllDeclaration: (node) => record(node.source),
    TSImportType: (node) => record(node.source),
    TSModuleDeclaration: (node) => record(node.id.type === "Literal" ? node.id : null),
    TSImportEqualsDeclaration: (node) =>
      record(
        node.moduleReference.type === "TSExternalModuleReference" ? node.moduleReference.expression : null
      ),
  }).visit(program);

  return { specifiers, paths: lineComments.flatMap((comment) => referencesOf(comment, "path")) };
}

// A module file's extension, with its module kind (`m`, `c` or none) when the extension carries one.
const MODULE_EXTENSION = /\.(?:([cm]?)[jt]s|[jt]sx)$/u;

// A relative specifier that names a directory: one ending in `/`, or whose last segment is `.` or `..`.
const DIRECTORY = /(?:^|\/)\.{0,2}$/u;

// The declaration files a relative specifier can resolve to from a file in `from`, as TypeScript resolves one under the
// fixture's Bundler resolution: a directory to its `index.d.ts` only (`resolve` drops a trailing `/`, so this reads the
// specifier as written); a declaration path as written; a module path to the one declaration kind its extension maps
// to (`.js`, `.jsx`, `.ts` and `.tsx` to `.d.ts`, `.mjs` and `.mts` to `.d.mts`, `.cjs` and `.cts` to `.d.cts`), so
// `./shape.mjs` names `shape.d.mts` and never `shape.d.ts`, then, as TypeScript tries next, the path as a directory's
// `index.d.ts` (`shape.mjs/index.d.ts`); a path without an extension to its `.d.ts`, or its directory's `index.d.ts`.
/** Resolve a relative declaration reference under the consumers’ Bundler resolution. */
export function declarationsOf(specifier: string, from: string): ReadonlyArray<string> {
  const path = resolve(from, specifier);
  const index = join(path, "index.d.ts");

  if (DIRECTORY.test(specifier)) {
    return [index];
  }
  if (/\.d\.[cm]?ts$/u.test(path)) {
    return [path];
  }

  const extension = MODULE_EXTENSION.exec(path);

  return extension === null
    ? [`${path}.d.ts`, index]
    : [`${path.slice(0, extension.index)}.d.${extension[1] ?? ""}ts`, index];
}
