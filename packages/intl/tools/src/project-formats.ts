// The app's `formats` module, loaded as the runtime gets it. A leaf, so a catalog import (catalog-import.ts, which
// Next's po-loader and Vite's `load` share) compiles with the app's formats synchronously, with no project-services
// runtime and without loading the extractor.
// Its evaluation, retry and memo (`loadSnapshot`) are shared with `ProjectFormats` (project-formats-service.ts), which
// reads the module through `FileSystem` for the hosts' Effect runtimes; each owns only its read and how it runs.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

import type { Formats } from "@elmeragroup/intl/internal/icu";

import { scanJsonMembers } from "./json-members";
import type { Problem } from "./problem";
import type { ProjectConfig } from "./project-config";

/** The app's formats, or why its module does not provide them. */
export type FormatsLoaded =
  | { readonly _tag: "Formats"; readonly formats: Formats | undefined }
  | { readonly _tag: "ConfigInvalid"; readonly problem: Problem };

/**
 * Load the app's `formats` from the module the config names. Node loads it (type stripping for TypeScript), so the
 * module must import nothing at runtime: a `satisfies Formats` object, with type-only imports, whose options are
 * JSON values. Reloaded whenever the module's content changes, so a long-lived dev server or watch build validates
 * what the app now imports. Synchronous, with a memo for the process: the loaders' path, which has no runtime.
 *
 * @param config - The project config.
 * @returns The formats (undefined when the config names none), or why the module does not provide them.
 */
export function loadFormats(config: ProjectConfig): FormatsLoaded {
  const module = config.formats;

  if (module === undefined) {
    return { _tag: "Formats", formats: undefined };
  }

  for (let attempt = 1; ; attempt += 1) {
    const content = readContent(module);

    if (content._tag === "FormatsUnloadable") {
      return unreadableFormats(config.root, module, content.reason);
    }

    const step = loadSnapshot(LOADED, config.root, module, content.text, attempt);

    if (step._tag !== "ReadAgain") {
      return step;
    }
  }
}

/**
 * The problem with a formats module that cannot be read.
 *
 * @param root - The project root, which the problem names the module from.
 * @param module - The module's absolute path.
 * @param reason - Why the read failed, as Node's synchronous read words it.
 * @returns The `FormatsInvalid` problem.
 */
export function unreadableFormats(root: string, module: string, reason: string): FormatsLoaded {
  return judgeFormats(root, module, { _tag: "FormatsUnloadable", reason });
}

/** One load's outcome for a text read of the module: the formats or their problem, or a reason to read it again. */
export type FormatsStep = FormatsLoaded | { readonly _tag: "ReadAgain" };

/**
 * Load the formats from one read of the module, the one policy of both memos: a memo hit for exactly that text, or an
 * evaluation of it (`evaluateModule`), kept only when it gave valid formats. Anything else runs again on the next load:
 * a cause outside the module's text (a module it imports, not there yet or not valid yet) may be gone by then, and a
 * module being fixed costs one evaluation per load. A refusal (the module changed while Node loaded it) asks the caller
 * to read the module again, ATTEMPTS times in total, and is then reported.
 *
 * @param memo - The caller's memo.
 * @param root - The project root, which a problem names the module from.
 * @param module - The module's absolute path.
 * @param text - The module's text, as the caller read it.
 * @param attempt - Which read of this load it is, from 1.
 * @returns The formats or their problem, or `ReadAgain`.
 */
export function loadSnapshot(
  memo: FormatsMemo,
  root: string,
  module: string,
  text: string,
  attempt: number
): FormatsStep {
  const hit = memo.get(module);

  if (hit?.content === text) {
    return { _tag: "Formats", formats: hit.formats };
  }

  const evaluated = evaluateModule(module, text);

  if (evaluated._tag === "FormatsChanged" && attempt < ATTEMPTS) {
    return { _tag: "ReadAgain" };
  }

  const judged = judgeFormats(root, module, evaluated);

  if (judged._tag === "Formats" && judged.formats !== undefined) {
    memo.set(module, { content: text, formats: judged.formats });
  }

  return judged;
}

// An evaluation of the config's formats module, judged: the formats, or the `FormatsInvalid` problem with them.
function judgeFormats(root: string, module: string, loaded: Evaluated): FormatsLoaded {
  const file = relative(root, module);
  const invalid = (message: string): FormatsLoaded => ({
    _tag: "ConfigInvalid",
    problem: {
      code: "FormatsInvalid",
      message,
      fix: `export the app's formats as \`export const formats = { … } satisfies Formats\` from ${file}, importing types only`,
      file,
    },
  });
  if (loaded._tag === "FormatsUnloadable") {
    return invalid(`cannot load: ${loaded.reason}`);
  }

  if (loaded._tag === "FormatsChanged") {
    const last = loaded.diagnostic === undefined ? "" : `; the last load failed with ${loaded.diagnostic}`;

    return invalid(`cannot load: ${CHANGED}, on all ${ATTEMPTS} attempts in total${last}`);
  }

  const { exported, nonJson } = loaded;

  // The formats reach the runtime through JSON, which turns Infinity into null (Intl then throws "out of range") and a
  // Date into a string; validating the module's own values would pass what the app never receives.
  if (nonJson !== undefined) {
    return invalid(
      `${nonJson}, which JSON does not carry: use a string, a finite number, a boolean, null, or an array or plain object of them`
    );
  }

  const fields =
    typeof exported === "object" && exported !== null
      ? new Map<string, unknown>(Object.entries(exported))
      : undefined;
  // The shape resolveFormats reads: optional dateTime, number and list maps of option objects. Intl validates the
  // options themselves when compileCatalog dry-formats with them.
  const isFormats =
    fields !== undefined &&
    [...fields].every(
      ([field, styles]) =>
        STYLE_KINDS.has(field) &&
        typeof styles === "object" &&
        styles !== null &&
        new Map<string, unknown>(Object.entries(styles))
          .values()
          .every((options) => typeof options === "object" && options !== null)
    );

  if (!isFormats) {
    return invalid("no `formats` export holding objects of named styles under dateTime, number or list");
  }

  // SAFETY: checked above to be an object whose dateTime, number and list fields map names to option objects, which
  // is Formats up to the option values, and compileCatalog's dry-format runs every style's options through Intl.
  return { _tag: "Formats", formats: exported as Formats };
}

const STYLE_KINDS = new Set(["dateTime", "number", "list"]);

// Why the evaluating Node refuses an evaluation: the entry's bytes as Node loaded them are not the text the parent read.
const CHANGED = "the formats module changed while Node loaded it";
// The refusal's signal, both parts required: this exit code (EX_TEMPFAIL) and, on stdout, which a refusing child
// writes nothing else to (it refuses before the module runs), the payload `{ "elmeraIntlRefused": CHANGED }` with the
// failed load's own error, if any, as `diagnostic`. Stderr stays the module's and Node's. A module faking both (it
// prints the payload and exits 75) only costs retries and a report: a refusal is never memoized.
const REFUSED = 75;
// How many reads and evaluations one load makes of a module that keeps changing while Node loads it, in total.
const ATTEMPTS = 3;

// The comparison of the entry's bytes with the parent's text, preloaded with --import before the evaluation's script
// (PRINT_FORMATS, the base's script byte for byte, so its diagnostics name the same lines). The parent's text comes on
// stdin, read to EOF first (so the module sees stdin at EOF). Node resolves and loads the entry as it always does,
// deciding its format from the bytes it read, and the hooks compare those bytes with the parent's text: the
// evaluation runs only when they are one text, so it is exactly what the memo is keyed by, format included (#17).
// Every load of the entry is compared: a load of its resolved URL, or of what the requested path is a link to at that
// moment, which Node 24 and 25's CommonJS loader loads again after a symlink is swapped onto the path. A resolution or
// a load that throws (the file gone, a partial save Node cannot strip) is compared with the bytes read here instead:
// bytes that differ, or none, refuse; the same bytes rethrow Node's error. A load that never compared fails the
// evaluation. Residuals: the modules the entry imports are read from disk (the memo keys the entry's text only); both
// sides decode UTF-8, so bytes that are not UTF-8 compare as U+FFFD; and on Node 24 and 25 the path can be swapped to
// another module and back between the CommonJS loader's resolution and the hook's look at the path, a window of
// microseconds that only a swap to another valid formats module could use, which no security boundary sits behind
// (the app's own files). `linkedTo` resolves the entry with Node's JavaScript `realpathSync`, not the hosts' way
// (real-path.ts): it names the module as Node's own loader resolved it, through that same call (toRealPath in
// lib/internal/modules/cjs/loader.js, finalizeResolution in lib/internal/modules/esm/resolve.js).
const COMPARE_ON_LOAD = `
import { readFileSync, realpathSync, writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
const requested = process.argv[1];
const snapshot = readFileSync(0, "utf8");
const refuse = (error) => {
  const diagnostic = error === undefined ? undefined : String(error).split("\\n")[0];
  writeSync(1, JSON.stringify({ elmeraIntlRefused: "${CHANGED}", diagnostic }));
  process.exit(${REFUSED});
};
const textOf = (source) => typeof source === "string" ? source : source == null ? undefined : Buffer.from(source).toString("utf8");
const readOf = (url) => { try { return readFileSync(fileURLToPath(url), "utf8"); } catch { return undefined; } };
const linkedTo = () => { try { return pathToFileURL(realpathSync(fileURLToPath(requested))).href; } catch { return undefined; } };
const unless = (url, error) => {
  if (readOf(url) !== snapshot) refuse(error);
  throw error;
};
let entry;
let compared = false;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== requested || entry !== undefined) return nextResolve(specifier, context);
    let resolved;
    try {
      resolved = nextResolve(specifier, context);
    } catch (error) {
      unless(requested, error);
    }
    entry = resolved.url;
    return resolved;
  },
  load(url, context, nextLoad) {
    if (entry === undefined || (url !== entry && url !== linkedTo())) return nextLoad(url, context);
    let loaded;
    try {
      loaded = nextLoad(url, context);
    } catch (error) {
      unless(url, error);
    }
    if (textOf(loaded.source) !== snapshot) refuse(undefined);
    compared = true;
    return loaded;
  },
});
process.on("exit", (code) => {
  if (code === 0 && !compared) {
    writeSync(2, "Error: the formats module was not loaded through the comparison with the text read\\n");
    process.exitCode = 1;
  }
});
`;

// Prints the module's `formats` export as JSON (`{}` when it has none), with the first value inside it that JSON would
// drop or change, as "<path> is <what>": only this process sees the values before serialization.
const PRINT_FORMATS = `
const { formats } = await import(process.argv[1]);
const nonJson = (value, path) => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? undefined : \`\${path} is \${value}\`;
  if (typeof value !== "object") return \`\${path} is \${value === undefined ? "undefined" : \`a \${typeof value}\`}\`;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return \`\${path} is a \${prototype.constructor?.name ?? "class instance"}\`;
  for (const [key, inner] of Object.entries(value)) {
    const found = nonJson(inner, \`\${path}.\${key}\`);
    if (found !== undefined) return found;
  }
  return undefined;
};
const found = formats === undefined ? undefined : nonJson(formats, "formats");
process.stdout.write(JSON.stringify(found === undefined ? { formats } : { nonJson: found }));
`;

/** The valid formats of each module path, with the text they were evaluated from: never a problem or a failure. */
export type FormatsMemo = Map<string, { readonly content: string; readonly formats: Formats }>;

// The loaders' memo: per process, keyed by the content, so an edit evaluates again and an unchanged module that
// evaluated costs one read.
const LOADED: FormatsMemo = new Map();

// What evaluating a formats module gave: its export and the first value JSON would not carry, why it failed, or a
// refusal (the module changed between its read and Node's load; retried, then reported, never memoized), with the
// load's own error when the load threw.
type Evaluated =
  | { readonly _tag: "Evaluated"; readonly exported: unknown; readonly nonJson: string | undefined }
  | { readonly _tag: "FormatsUnloadable"; readonly reason: string }
  | { readonly _tag: "FormatsChanged"; readonly diagnostic: string | undefined };

function readContent(
  path: string
):
  | { readonly _tag: "Content"; readonly text: string }
  | { readonly _tag: "FormatsUnloadable"; readonly reason: string } {
  try {
    return { _tag: "Content", text: readFileSync(path, "utf8") };
  } catch (error) {
    return { _tag: "FormatsUnloadable", reason: error instanceof Error ? error.message : String(error) };
  }
}

type StaticJsonValue = string | number | boolean | null | ReadonlyArray<StaticJsonValue> | StaticJsonObject;
type StaticJsonObject = { [key: string]: StaticJsonValue };

// The longest text, in UTF-16 code units, read statically: JSON prints any one unit in at most six bytes (a control
// character or lone surrogate as `\u0000`), so 6 × 131,072 bytes and the `{"formats":}` envelope stay under the
// evaluating child's 1 MiB output cap. Longer text goes to Node, which reports that cap itself (ENOBUFS).
const MAX_STATIC_FORMATS_LENGTH = 131_072;
const MAX_STATIC_DEPTH = 32;
// Reserved words, strict-mode restricted bindings, and unary TS type operators that must fall back to Node.
const RESERVED_WORDS = /* @__PURE__ */ new Set(
  /* @__PURE__ */ (
    "arguments await break case catch class const continue debugger default delete do else enum eval export extends " +
    "false finally for function if implements import in infer instanceof interface keyof let new null package private " +
    "protected public readonly return static super switch this throw true try typeof unique var void while with yield"
  ).split(" ")
);
// One token of the static subset (group 2), after its whitespace and comments (group 1): a punctuator, a string with
// JSON's escapes and `\'`, a decimal number, an ASCII word, or the end (`""`). Each part matches a text one way only, so
// no backtracking can reread a comment or a string as code: a line comment runs to its line's end, a block comment to
// its first `*/`.
const STATIC_TOKEN =
  /((?:[\t\n\r \u2028\u2029]|\/\/[^\n\r\u2028\u2029]*(?![^\n\r\u2028\u2029])|\/\*(?:[^*]|\*(?!\/))*\*\/)*)([{}[\]:,;=]|"(?:[^\n\r"\\]|\\["'\\bfnrt]|\\u[\dA-Fa-f]{4})*"|'(?:[^\n\r'\\]|\\["'\\bfnrt]|\\u[\dA-Fa-f]{4})*'|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?|[$A-Z_a-z][\w$]*|$)/uy;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/u;
const STRING_ESCAPE = /\\(?:u([\dA-Fa-f]{4})|(.))/gu;
const ESCAPED: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["'", "'"],
  ["\\", "\\"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

const isWord = (token: string | undefined): token is string =>
  token !== undefined && /^[$A-Z_a-z]/u.test(token);
const isBinding = (token: string | undefined): boolean => isWord(token) && !RESERVED_WORDS.has(token);
const isString = (token: string | undefined): token is string =>
  token?.startsWith('"') === true || token?.startsWith("'") === true;

function decodeString(token: string): string {
  return token
    .slice(1, -1)
    .replaceAll(STRING_ESCAPE, (_, hex: string | undefined, escaped: string) =>
      hex === undefined ? (ESCAPED.get(escaped) ?? escaped) : String.fromCodePoint(Number.parseInt(hex, 16))
    );
}

// A module's `formats` read without running it: a pure module exporting a JSON-like object literal (with optional
// type-only imports, a type annotation, and a same-line `as const` or `satisfies`), in microseconds and with no Node
// child, which keeps `po-loader` and `./compile` free of oxc and Effect. `undefined` for anything outside that subset,
// which `evaluateModule` evaluates in Node.
function tryParseStaticFormats(content: string, allowTs: boolean): StaticJsonObject | undefined {
  let pos = content.startsWith("﻿") ? 1 : 0;
  let newline = false;
  // Whether a line terminator precedes the last token read.
  const onNewLine = (): boolean => newline;

  // The next token, `""` at the end, `undefined` (for good: the position stays) at text outside the subset.
  const next = (): string | undefined => {
    STATIC_TOKEN.lastIndex = pos;
    const match = STATIC_TOKEN.exec(content);

    if (match === null) {
      return undefined;
    }

    pos = STATIC_TOKEN.lastIndex;
    newline = LINE_TERMINATOR.test(match[1] ?? "");

    return match[2];
  };

  const readValue = (token: string | undefined, depth: number): StaticJsonValue | undefined => {
    if (token === undefined || depth > MAX_STATIC_DEPTH) {
      return undefined;
    }

    if (token === "{") {
      return readObject(depth);
    }

    if (token === "[") {
      return readArray(depth);
    }

    if (isString(token)) {
      return decodeString(token);
    }

    if (/^-?\d/u.test(token)) {
      const number = Number(token);

      // JSON.stringify turns `-0` into `0`, matching PRINT_FORMATS.
      return Number.isFinite(number) ? (Object.is(number, -0) ? 0 : number) : undefined;
    }

    return token === "true" ? true : token === "false" ? false : token === "null" ? null : undefined;
  };

  const readArray = (depth: number): Array<StaticJsonValue> | undefined => {
    const array: Array<StaticJsonValue> = [];

    for (let token = next(); token !== "]";) {
      const item = readValue(token, depth + 1);

      if (item === undefined) {
        return undefined;
      }

      array.push(item);
      token = next();

      if (token === ",") {
        token = next();
      } else if (token !== "]") {
        return undefined;
      }
    }

    return array;
  };

  const readObject = (depth: number): StaticJsonObject | undefined => {
    const object: StaticJsonObject = {};

    for (let token = next(); token !== "}";) {
      const key = isString(token) ? decodeString(token) : isWord(token) ? token : undefined;

      if (key === undefined || key === "__proto__" || next() !== ":") {
        return undefined;
      }

      const value = readValue(next(), depth + 1);

      if (value === undefined) {
        return undefined;
      }

      // Defined, not assigned, as the literal defines it.
      Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
      token = next();

      if (token === ",") {
        token = next();
      } else if (token !== "}") {
        return undefined;
      }
    }

    return object;
  };

  // `{ a, b as c }`, after its `{`.
  const readNamedImports = (): boolean => {
    for (let token = next(); token !== "}";) {
      if (!isBinding(token)) {
        return false;
      }

      token = next();

      if (token === "as") {
        if (!isBinding(next())) {
          return false;
        }

        token = next();
      }

      if (token === ",") {
        token = next();
      } else if (token !== "}") {
        return false;
      }
    }

    return true;
  };

  let token = next();

  // `import type … from "…"`, each ended by `;` or a line terminator, as Node's ASI requires.
  while (token === "import") {
    if (!allowTs || next() !== "type") {
      return undefined;
    }

    token = next();

    if (token === "{" ? !readNamedImports() : !isBinding(token)) {
      return undefined;
    }

    if (next() !== "from" || !isString(next())) {
      return undefined;
    }

    token = next();

    if (token === ";") {
      token = next();
    } else if (!onNewLine() && token !== "") {
      return undefined;
    }
  }

  if (token !== "export" || next() !== "const" || next() !== "formats") {
    return undefined;
  }

  token = next();

  // `: Formats`.
  if (allowTs && token === ":") {
    if (!isBinding(next())) {
      return undefined;
    }

    token = next();
  }

  if (token !== "=" || next() !== "{") {
    return undefined;
  }

  const exported = readObject(0);

  if (exported === undefined) {
    return undefined;
  }

  token = next();

  // A same-line `as const` or `satisfies Formats` (`[no LineTerminator here]`).
  const modifiable = allowTs && !onNewLine();

  if (modifiable && token === "as") {
    if (next() !== "const") {
      return undefined;
    }

    token = next();
  } else if (modifiable && token === "satisfies") {
    if (!isBinding(next())) {
      return undefined;
    }

    token = next();
  }

  if (token === ";") {
    token = next();
  }

  return token === "" ? exported : undefined;
}

// Whether Node reads a `.ts` file in `dir` as an ES module: its nearest package.json is valid UTF-8 JSON with no
// escaped keys, an optional string `name`, and `type` unset or `"module"`. Anything unusual falls back to Node, an
// object holding a member name twice too (`scanJsonMembers`): `JSON.parse` keeps the last of a repeated `name` or
// `type`, and Node validates one it discards.
function isEsmTsDirectory(dir: string): boolean {
  for (let current = dir; ; current = dirname(current)) {
    const manifest = join(current, "package.json");

    // A check Node's permission model denies (a manifest outside `--allow-fs-read`) throws `ERR_ACCESS_DENIED`, which
    // leaves the module to Node too.
    try {
      if (existsSync(manifest)) {
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(manifest));

        if (raw.includes("\\u")) {
          return false;
        }

        const parsed: unknown = JSON.parse(raw);

        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return false;
        }

        if (scanJsonMembers(raw, [])._tag === "Duplicate") {
          return false;
        }

        const name: unknown = Object.getOwnPropertyDescriptor(parsed, "name")?.value;
        const type: unknown = Object.getOwnPropertyDescriptor(parsed, "type")?.value;

        return (name === undefined || typeof name === "string") && (type === undefined || type === "module");
      }
    } catch {
      return false;
    }

    if (dirname(current) === current) {
      return true;
    }
  }
}

// A formats module read statically (`tryParseStaticFormats`), when its text is in the static subset and it is an ES
// module, by its real path's extension as Node tells: `.mjs`, `.mts`, or `.ts` in an ES module package. As
// `COMPARE_ON_LOAD` does, the file must still hold the text read, or it changed. `undefined` for Node to evaluate,
// and so when Node may load other bytes than the text read: its import loads the file its JavaScript `realpathSync`
// names (finalizeResolution), which on Node 24 and 25 resolves a symlink's target lexically (`current/../x.ts`) where
// the file system, whose read gave the text, follows `current` first; the native `realpath` is the file system's
// answer. Also when either fails to resolve the path, so Node gives the diagnostic its import would. On POSIX also for a backslash in a file name, which Node's import refuses (`ERR_INVALID_MODULE_SPECIFIER`:
// the URL encodes it as `%5C`).
function tryStaticFormats(path: string, content: string): Evaluated | undefined {
  if (content.length > MAX_STATIC_FORMATS_LENGTH) {
    return undefined;
  }

  let realPath: string;
  let readPath: string;
  try {
    realPath = realpathSync(path);
    readPath = realpathSync.native(path);
  } catch {
    // Node's import resolves the path itself and words its own failure.
    return undefined;
  }

  if (readPath !== realPath || (sep === "/" && (path.includes("\\") || realPath.includes("\\")))) {
    return undefined;
  }

  // Node's own reading of the extension: a dotfile named `.ts` or `.mts` has none and runs as JavaScript.
  const extension = extname(realPath);
  const isTs = extension === ".ts" || extension === ".mts";

  // Node refuses type-stripping inside `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`).
  if (isTs && /(?:^|[/\\])node_modules(?:[/\\]|$)/u.test(realPath)) {
    return undefined;
  }

  const exported = isTs || extension === ".mjs" ? tryParseStaticFormats(content, isTs) : undefined;

  if (exported === undefined || (extension === ".ts" && !isEsmTsDirectory(dirname(realPath)))) {
    return undefined;
  }

  let onDisk: string | undefined;
  try {
    onDisk = readFileSync(path, "utf8");
  } catch {
    onDisk = undefined;
  }

  return onDisk === content
    ? { _tag: "Evaluated", exported, nonJson: undefined }
    : { _tag: "FormatsChanged", diagnostic: undefined };
}

/*
 * Evaluate a formats module's text in a fresh Node, with `spawnSync`, for the loaders and `ProjectFormats` alike. A fresh Node
 * because Node's module cache, which require and import share, never evicts an ES module, so an in-process load would
 * keep the first content for the life of a dev server.
 *
 * `spawnSync`, not effect/process's `ChildProcessSpawner`, on purpose: its semantics are the CLI's contract, and the
 * Effect spawner does not reproduce them. It caps the combined output at 1 MiB with its `ENOBUFS` reason, keeps the
 * child in the CLI's process group (Ctrl-C reaches it), keeps stderr when a signal ends the child, and decodes stdout
 * keeping a byte order mark (so a module that prints one is "writes to stdout"). The text goes to the child on stdin,
 * which the child reads to EOF before the module loads, so stdout still carries the result alone and the module still
 * sees stdin at EOF; the child evaluates the module only when Node's bytes of it are that text.
 *
 * It takes the module's absolute path, which Node resolves and decides the format by, and the module's text as the
 * caller read it, and gives what evaluating that text gave, or `FormatsChanged` when Node loaded other bytes.
 */
function evaluateModule(path: string, content: string): Evaluated {
  const staticResult = tryStaticFormats(path, content);
  if (staticResult !== undefined) {
    return staticResult;
  }

  const child = spawnSync(
    process.execPath,
    [
      `--import=data:text/javascript,${encodeURIComponent(COMPARE_ON_LOAD)}`,
      "--input-type=module",
      "--eval",
      PRINT_FORMATS,
      pathToFileURL(path).href,
    ],
    // The host's NODE_OPTIONS (an inspector port, a loader) belong to the host, not to this evaluation.
    { encoding: "utf8", input: content, env: { ...process.env, NODE_OPTIONS: "" } }
  );

  return child.error === undefined
    ? parseEvaluation(child.status, child.stdout, child.stderr)
    : { _tag: "FormatsUnloadable", reason: child.error.message };
}

// A refusal's payload on stdout, or undefined when stdout carries none.
function refusalOf(stdout: string): Evaluated | undefined {
  let printed: unknown;
  try {
    printed = JSON.parse(stdout);
  } catch {
    return undefined;
  }

  const fields =
    typeof printed === "object" && printed !== null
      ? new Map<string, unknown>(Object.entries(printed))
      : undefined;
  const diagnostic = fields?.get("diagnostic");

  return fields?.get("elmeraIntlRefused") === CHANGED
    ? { _tag: "FormatsChanged", diagnostic: typeof diagnostic === "string" ? diagnostic : undefined }
    : undefined;
}

/**
 * Read what the evaluating Node printed.
 *
 * @param status - Its exit code; null when a signal ended it.
 * @param stdout - What it printed on stdout.
 * @param stderr - What it printed on stderr.
 * @returns The evaluation.
 */
function parseEvaluation(status: number | null, stdout: string, stderr: string): Evaluated {
  if (status !== 0) {
    const refusal = status === REFUSED ? refusalOf(stdout) : undefined;

    if (refusal !== undefined) {
      return refusal;
    }

    // The error line, not Node's stack and source excerpt around it.
    const reason = stderr.split("\n").find((line) => /^\w*Error\b/u.test(line)) ?? stderr.trim();

    return { _tag: "FormatsUnloadable", reason };
  }

  let printed: unknown;
  try {
    printed = JSON.parse(stdout);
  } catch {
    return { _tag: "FormatsUnloadable", reason: "the module writes to stdout when loaded" };
  }

  const fields =
    typeof printed === "object" && printed !== null
      ? new Map<string, unknown>(Object.entries(printed))
      : undefined;
  const nonJson = fields?.get("nonJson");

  return {
    _tag: "Evaluated",
    exported: fields?.get("formats"),
    nonJson: typeof nonJson === "string" ? nonJson : undefined,
  };
}
