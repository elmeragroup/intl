// The app's `formats` module, loaded as the runtime gets it. A leaf, so a catalog import (catalog-import.ts, which
// Next's po-loader and Vite's `load` share) compiles with the app's formats synchronously, with no project-services
// runtime and without loading the extractor.
// Its evaluation, retry and memo (`loadSnapshot`) are shared with `ProjectFormats` (project-formats-service.ts), which
// reads the module through `FileSystem` for the hosts' Effect runtimes; each owns only its read and how it runs.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { pathToFileURL } from "node:url";

import type { Formats } from "@elmeragroup/intl/internal/icu";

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

function skipLineComment(content: string, start: number, len: number): number {
  let index = start;
  while (index < len) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- line terminator check
    const ch = content.charCodeAt(index);
    index += 1;
    if (ch === 10 || ch === 13) {
      break;
    }
  }

  return index;
}

// Zero-dependency static evaluator for pure formats modules exporting a JSON-like object literal (with optional
// type-only imports and `as const` / `satisfies` modifiers). Runs in microseconds without spawning a Node subprocess,
// keeping `po-loader` and `./compile` free of oxc and Effect. Anything outside this pure static subset (value imports,
// dynamic expressions, non-JSON literals, CJS, `.js` files whose module kind depends on `package.json`, or any syntax
// ambiguity) returns `undefined` so `evaluateModule` falls back to the full Node child evaluation.
function tryParseStaticFormats(content: string, allowTs: boolean): StaticJsonObject | undefined {
  const len = content.length;
  let pos = content.startsWith("\uFEFF") ? 1 : 0;

  const skipTrivia = (): boolean => {
    while (pos < len) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- JS whitespace and comment delimiters are ASCII
      const c = content.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) {
        pos += 1;
        continue;
      }
      if (c === 47 && pos + 1 < len) {
        // oxlint-disable-next-line unicorn/prefer-code-point -- JS comment markers `//` and `/*` are ASCII
        const next = content.charCodeAt(pos + 1);
        if (next === 47) {
          pos = skipLineComment(content, pos + 2, len);
          continue;
        }
        if (next === 42) {
          const end = content.indexOf("*/", pos + 2);
          if (end === -1) {
            return false;
          }
          pos = end + 2;
          continue;
        }
      }
      break;
    }

    return true;
  };

  const readIdent = (): string | undefined => {
    const start = pos;
    if (pos >= len) {
      return undefined;
    }
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII JS identifier fast subset
    const first = content.charCodeAt(pos);
    if (!(((first | 32) - 97) >>> 0 < 26 || first === 95 || first === 36)) {
      return undefined;
    }
    pos += 1;
    while (pos < len) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII JS identifier fast subset
      const c = content.charCodeAt(pos);
      if (!(((c | 32) - 97) >>> 0 < 26 || (c - 48) >>> 0 < 10 || c === 95 || c === 36)) {
        break;
      }
      pos += 1;
    }

    return content.slice(start, pos);
  };

  const readString = (): string | undefined => {
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII quote delimiters `"` and `'`
    const quote = content.charCodeAt(pos);
    if (quote !== 34 && quote !== 39) {
      return undefined;
    }
    pos += 1;
    let result = "";
    let chunkStart = pos;
    while (pos < len) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- scanning string for quote, escape, or newline
      const c = content.charCodeAt(pos);
      if (c === quote) {
        if (pos > chunkStart) {
          result += content.slice(chunkStart, pos);
        }
        pos += 1;

        return result;
      }
      if (c === 10 || c === 13) {
        return undefined;
      }
      if (c === 92) {
        if (pos > chunkStart) {
          result += content.slice(chunkStart, pos);
        }
        pos += 1;
        if (pos >= len) {
          return undefined;
        }
        // oxlint-disable-next-line unicorn/prefer-code-point -- standard JSON/JS escape character
        const esc = content.charCodeAt(pos);
        pos += 1;
        if (esc === 34) {
          result += '"';
        } else if (esc === 39) {
          result += "'";
        } else if (esc === 92) {
          result += "\\";
        } else if (esc === 110) {
          result += "\n";
        } else if (esc === 114) {
          result += "\r";
        } else if (esc === 116) {
          result += "\t";
        } else if (esc === 98) {
          result += "\b";
        } else if (esc === 102) {
          result += "\f";
        } else if (esc === 117 && pos + 4 <= len) {
          const hex = content.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/u.test(hex)) {
            return undefined;
          }
          result += String.fromCodePoint(Number.parseInt(hex, 16));
          pos += 4;
        } else {
          return undefined;
        }
        chunkStart = pos;
        continue;
      }
      pos += 1;
    }

    return undefined;
  };

  const readNumber = (): number | undefined => {
    const start = pos;
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `-`
    if (pos < len && content.charCodeAt(pos) === 45) {
      pos += 1;
    }
    const intStart = pos;
    while (pos < len) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII digit
      const c = content.charCodeAt(pos);
      if ((c - 48) >>> 0 >= 10) {
        break;
      }
      pos += 1;
    }
    if (pos === intStart) {
      return undefined;
    }
    // Reject leading-zero octal-like literals (`01`, `-01`) so Node's strict-mode error runs.
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `0`
    if (pos - intStart > 1 && content.charCodeAt(intStart) === 48) {
      return undefined;
    }
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `.`
    if (pos < len && content.charCodeAt(pos) === 46) {
      pos += 1;
      const fracStart = pos;
      while (pos < len) {
        // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII digit
        const c = content.charCodeAt(pos);
        if ((c - 48) >>> 0 >= 10) {
          break;
        }
        pos += 1;
      }
      if (pos === fracStart) {
        return undefined;
      }
    }
    if (pos < len) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII exponent or suffix check
      const c = content.charCodeAt(pos);
      if (c === 101 || c === 69) {
        pos += 1;
        if (pos < len) {
          // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `+` / `-`
          const sign = content.charCodeAt(pos);
          if (sign === 43 || sign === 45) {
            pos += 1;
          }
        }
        const expStart = pos;
        while (pos < len) {
          // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII digit
          const d = content.charCodeAt(pos);
          if ((d - 48) >>> 0 >= 10) {
            break;
          }
          pos += 1;
        }
        if (pos === expStart) {
          return undefined;
        }
      }
    }
    // Bail on bigint suffix `n`, hex `0x`, numeric separators `_`, or trailing identifier chars.
    if (pos < len) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII boundary check
      const next = content.charCodeAt(pos);
      if (((next | 32) - 97) >>> 0 < 26 || next === 95 || next === 36 || next === 46) {
        return undefined;
      }
    }

    const num = Number(content.slice(start, pos));
    if (!Number.isFinite(num)) {
      return undefined;
    }

    // JSON.stringify turns `-0` into `0`, matching PRINT_FORMATS.
    return Object.is(num, -0) ? 0 : num;
  };

  const readValue = (depth: number): { readonly ok: true; readonly value: StaticJsonValue } | undefined => {
    if (depth > 32 || !skipTrivia() || pos >= len) {
      return undefined;
    }
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII JSON literal leading char
    const c = content.charCodeAt(pos);
    if (c === 123) {
      const obj = readObject(depth + 1);

      return obj === undefined ? undefined : { ok: true, value: obj };
    }
    if (c === 91) {
      pos += 1;
      const arr: Array<StaticJsonValue> = [];
      for (;;) {
        if (!skipTrivia() || pos >= len) {
          return undefined;
        }
        // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `]`
        if (content.charCodeAt(pos) === 93) {
          pos += 1;

          return { ok: true, value: arr };
        }
        const item = readValue(depth + 1);
        if (item === undefined || !skipTrivia() || pos >= len) {
          return undefined;
        }
        arr.push(item.value);
        // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `,` or `]`
        const sep = content.charCodeAt(pos);
        if (sep === 44) {
          pos += 1;
        } else if (sep === 93) {
          pos += 1;

          return { ok: true, value: arr };
        } else {
          return undefined;
        }
      }
    }
    if (c === 34 || c === 39) {
      const str = readString();

      return str === undefined ? undefined : { ok: true, value: str };
    }
    if (c === 45 || (c - 48) >>> 0 < 10) {
      const num = readNumber();

      return num === undefined ? undefined : { ok: true, value: num };
    }
    const word = readIdent();
    if (word === "true") {
      return { ok: true, value: true };
    }
    if (word === "false") {
      return { ok: true, value: false };
    }
    if (word === "null") {
      return { ok: true, value: null };
    }

    return undefined;
  };

  const readObject = (depth: number): StaticJsonObject | undefined => {
    // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `{`
    if (pos >= len || content.charCodeAt(pos) !== 123) {
      return undefined;
    }
    pos += 1;
    const obj: StaticJsonObject = {};
    for (;;) {
      if (!skipTrivia() || pos >= len) {
        return undefined;
      }
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `}`
      if (content.charCodeAt(pos) === 125) {
        pos += 1;

        return obj;
      }
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII quote check for property key
      const c = content.charCodeAt(pos);
      let key: string | undefined;
      if (c === 34 || c === 39) {
        key = readString();
      } else {
        key = readIdent();
      }
      if (key === undefined || key === "__proto__" || !skipTrivia() || pos >= len) {
        return undefined;
      }
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `:`
      if (content.charCodeAt(pos) !== 58) {
        return undefined;
      }
      pos += 1;
      const val = readValue(depth + 1);
      if (val === undefined || !skipTrivia() || pos >= len) {
        return undefined;
      }
      obj[key] = val.value;
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `,` or `}`
      const sep = content.charCodeAt(pos);
      if (sep === 44) {
        pos += 1;
      } else if (sep === 125) {
        pos += 1;

        return obj;
      } else {
        return undefined;
      }
    }
  };

  // Skip leading `import type ... from "...";` declarations when TypeScript syntax is permitted.
  for (;;) {
    if (!skipTrivia()) {
      return undefined;
    }
    const save = pos;
    const kw = readIdent();
    if (allowTs && kw === "import") {
      if (!skipTrivia() || readIdent() !== "type") {
        return undefined;
      }
      // Accept `import type { ... } from "...";` or `import type Ident from "...";`.
      if (!skipTrivia() || pos >= len) {
        return undefined;
      }
      // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `{`
      if (content.charCodeAt(pos) === 123) {
        const close = content.indexOf("}", pos + 1);
        if (close === -1) {
          return undefined;
        }
        pos = close + 1;
      } else if (readIdent() === undefined) {
        return undefined;
      }
      if (!skipTrivia() || readIdent() !== "from" || !skipTrivia() || readString() === undefined) {
        return undefined;
      }
      if (!skipTrivia()) {
        return undefined;
      }
      // oxlint-disable-next-line unicorn/prefer-code-point -- optional ASCII `;`
      if (pos < len && content.charCodeAt(pos) === 59) {
        pos += 1;
      }
      continue;
    }

    pos = save;
    break;
  }

  if (
    readIdent() !== "export" ||
    !skipTrivia() ||
    readIdent() !== "const" ||
    !skipTrivia() ||
    readIdent() !== "formats" ||
    !skipTrivia()
  ) {
    return undefined;
  }

  // Optional `: Formats` type annotation in TypeScript modules.
  // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `:`
  if (allowTs && pos < len && content.charCodeAt(pos) === 58) {
    pos += 1;
    if (!skipTrivia() || readIdent() === undefined || !skipTrivia()) {
      return undefined;
    }
  }

  // oxlint-disable-next-line unicorn/prefer-code-point -- ASCII `=`
  if (pos >= len || content.charCodeAt(pos) !== 61) {
    return undefined;
  }
  pos += 1;
  if (!skipTrivia()) {
    return undefined;
  }

  const exported = readObject(0);
  if (exported === undefined || !skipTrivia()) {
    return undefined;
  }

  // Optional trailing `as const` or `satisfies Formats` in TypeScript modules.
  if (allowTs && pos < len) {
    const save = pos;
    const modifier = readIdent();
    if (modifier === "as") {
      if (!skipTrivia() || readIdent() !== "const" || !skipTrivia()) {
        return undefined;
      }
    } else if (modifier === "satisfies") {
      if (!skipTrivia() || readIdent() === undefined || !skipTrivia()) {
        return undefined;
      }
    } else {
      pos = save;
    }
  }

  // oxlint-disable-next-line unicorn/prefer-code-point -- optional ASCII `;`
  if (pos < len && content.charCodeAt(pos) === 59) {
    pos += 1;
  }

  if (!skipTrivia() || pos !== len) {
    return undefined;
  }

  return exported;
}

function tryStaticFormats(path: string, content: string): Evaluated | undefined {
  const allowTs = path.endsWith(".ts") || path.endsWith(".mts");
  if (!allowTs && !path.endsWith(".mjs")) {
    return undefined;
  }

  const exported = tryParseStaticFormats(content, allowTs);
  if (exported === undefined) {
    return undefined;
  }

  // Match `COMPARE_ON_LOAD`: confirm the file on disk still holds the exact text read before trusting the parse.
  let onDisk: string;
  try {
    onDisk = readFileSync(path, "utf8");
  } catch {
    return { _tag: "FormatsChanged", diagnostic: undefined };
  }

  if (onDisk !== content) {
    return { _tag: "FormatsChanged", diagnostic: undefined };
  }

  return { _tag: "Evaluated", exported, nonJson: undefined };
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
