// The project config, `elmera-intl.json`: its parse, a pure function of the file's text, and the synchronous read
// `withIntl` needs (Next calls it inside next.config, which returns synchronously). A leaf beside problem.ts, so
// next.config loads neither the extractor nor the rest of the project module.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";

import type { Problem } from "./problem";
import { isSourceLocale } from "./project-catalogs";
import { realPathSync } from "./real-path";

/** The config file name the CLI looks for in the project root. */
export const CONFIG_FILE = "elmera-intl.json";

/** A parsed `elmera-intl.json`. */
export type ProjectConfig = {
  /** The directory paths in the config are relative to. */
  readonly root: string;
  /** Glob patterns of source files to extract, root-relative and normalized (`parseConfig` drops a leading `./`). */
  readonly include: ReadonlyArray<string>;
  /** Glob patterns to skip, normalized like `include`; `node_modules` is always skipped. */
  readonly exclude: ReadonlyArray<string>;
  /** Catalog path pattern with a `{locale}` placeholder, ending in `.po`. */
  readonly catalogs: string;
  /**
   * Locales to keep catalogs for. The source (English) needs none: unconfigured, its catalog compiles from any
   * configured PO's msgids (`?source`); configured, from its own PO.
   */
  readonly locales: ReadonlyArray<string>;
  /**
   * The locale each locale that inherits takes its untranslated phrases from (`"inherits": { "nb-x-guen": "nb" }`): both
   * configured, neither `en`, of one language and its plural rules, and the inherited one inheriting from none itself.
   * Empty when the config names none: a parent is never inferred from a tag (`pt` and `pt-BR` stay two locales, each
   * translated in full).
   */
  readonly inherits: ReadonlyMap<string, string>;
  /**
   * Absolute path of the module whose `formats` export is the app's `formats`, when the app has any. The runtime
   * adapter imports it, and `check` and the loaders load it, so all three validate and format with one definition.
   */
  readonly formats: string | undefined;
};

/** A config file read and parsed: the config, or the one problem with it. */
export type ConfigLoaded =
  | { readonly _tag: "Config"; readonly config: ProjectConfig }
  | { readonly _tag: "ConfigInvalid"; readonly problem: Problem };

const CONFIG_EXAMPLE =
  '{ "include": ["src/**/*.{ts,tsx}"], "catalogs": "messages/{locale}.po", "locales": ["nb"], "formats": "src/intl-formats.ts" }';

/** What a `formats` path must end in: a module Node loads. */
const FORMATS_MODULE = /\.(?:ts|mts|js|mjs)$/u;

/** What each config field must be, as its problem says it. */
const FIELD_PROBLEMS = {
  include: '"include" must be a non-empty array of glob strings',
  exclude: '"exclude" must be an array of glob strings',
  locales: '"locales" must be a non-empty array of locale strings',
  catalogs: '"catalogs" must be a path pattern with {locale} ending in .po',
  inherits:
    '"inherits" must be an object naming the locale each inheriting locale takes its untranslated phrases from, such as { "nb-x-guen": "nb" }',
  formats: '"formats" must be the path of a .ts or .js module exporting `formats`',
} as const;

// A path's separators, both: a config is read on POSIX and Windows hosts alike, and a POSIX file name holding a
// backslash before `..` is no catalog anyone writes.
const SEPARATOR = /[\\/]/u;
const ALIASING = "a directory the sync creates could make two locales' paths name one catalog";

// The problem with a `catalogs` pattern that climbs out of a directory named after the locale.
const CLIMBING_CATALOGS = `"catalogs" must not hold a ".." segment anywhere after the first segment holding {locale} (${ALIASING})`;

/**
 * The problem with catalog paths that two locales could share: a locale that is no locale identifier
 * `Intl.getCanonicalLocales` accepts (a subset of BCP 47: `en-GB-oed`, a grandfathered tag, is refused), two locales
 * that are one identifier (compared canonically: `nb` and `NB`, `iw` and `he`), or any `..` segment after the first
 * segment that holds `{locale}`, however far after. A locale names its catalog file, the PO's `Language` header and how
 * its messages format, so it must be an identifier; a path-like value (`/nb`, `../messages/nb`) would name another locale's catalog through another
 * string. Only a `..` after the locale can cancel the one part of a path that differs between locales, so only there
 * can a directory the sync creates for one locale make its path reach a catalog another locale's path names, after the
 * write guard read it as absent (#18); a `..` before the locale is the same for every locale and stays valid. With
 * these, each locale's catalog path is a string of its own: identifiers hold no separator and no `.` segment, and two whose
 * canonical forms differ also differ once case-folded, so no case-insensitive file system folds them into one name.
 * The spelling is kept as written (`en-us` stays valid): it is the catalog's file name.
 *
 * @param catalogs - The `catalogs` pattern, holding `{locale}`.
 * @param locales - The configured locales.
 * @returns What the problem says, or undefined when every locale's path is its own.
 */
function sharedCatalogPath(catalogs: string, locales: ReadonlyArray<string>): string | undefined {
  const tags = new Map<string, string>();
  for (const locale of locales) {
    const tag = canonicalTag(locale);

    if (tag === undefined) {
      return `locale ${JSON.stringify(locale)} is not a locale identifier Intl.getCanonicalLocales accepts (such as "nb" or "pt-BR"): it names the locale's catalog and how its messages format`;
    }

    const earlier = tags.get(tag.toLowerCase());

    if (earlier !== undefined) {
      return earlier === locale
        ? `locale ${JSON.stringify(locale)} is listed twice: each locale needs a catalog of its own`
        : `locales ${JSON.stringify(earlier)} and ${JSON.stringify(locale)} are one locale identifier, ${tag}: each locale needs a catalog of its own`;
    }

    tags.set(tag.toLowerCase(), locale);
  }

  const segments = catalogs.split(SEPARATOR);
  // The pattern holds `{locale}`, which holds no separator, so one segment holds it.
  const first = segments.findIndex((segment) => segment.includes("{locale}"));

  return segments.slice(first + 1).includes("..") ? CLIMBING_CATALOGS : undefined;
}

// A locale's canonical identifier, or undefined when Intl.getCanonicalLocales refuses it (a RangeError).
function canonicalTag(locale: string): string | undefined {
  try {
    return Intl.getCanonicalLocales(locale)[0];
  } catch {
    return undefined;
  }
}

/**
 * The problem with one `inherits` entry, for the smallest rule that gives an inherited phrase one meaning. Both locales
 * are configured, spelled as `locales` spells them: each names a catalog. Neither is `en`, whose text is the msgids: an
 * untranslated phrase renders those already. The parent inherits from none itself, so a phrase is looked up in one
 * other catalog and no chain can loop. They share a language, so a phrase written for the parent reads as the child's.
 * And they share its plural rules: `check` judges a phrase once, in the parent, and the child formats it, so a plural
 * that keeps its counts apart in one must in the other (`pt` counts 0 as `one`, `pt-PT` as `other`).
 *
 * @param child - The locale that inherits.
 * @param parent - The locale it inherits from.
 * @param locales - The configured locales, each an identifier (`sharedCatalogPath`).
 * @param inheriting - Every locale that inherits.
 * @returns What the problem says, or undefined when the entry holds.
 */
function inheritanceProblem(
  child: string,
  parent: string,
  locales: ReadonlyArray<string>,
  inheriting: ReadonlySet<string>
): string | undefined {
  const unknown = [child, parent].find((locale) => !locales.includes(locale));

  if (unknown !== undefined) {
    return `"inherits" names ${JSON.stringify(unknown)}, which "locales" does not list: spell it as "locales" does, or add it there`;
  }

  if (isSourceLocale(child) || isSourceLocale(parent)) {
    return `"inherits" must not name "en", the source locale: its text is the msgids, which no locale has to inherit`;
  }

  const entry = `locale ${JSON.stringify(child)} inherits from ${JSON.stringify(parent)}`;

  if (child === parent) {
    return `${entry}, itself`;
  }

  if (inheriting.has(parent)) {
    return `${entry}, which inherits too: name a locale that inherits from none`;
  }

  if (new Intl.Locale(child).language !== new Intl.Locale(parent).language) {
    return `${entry}, a locale of another language`;
  }

  return samePlurals(child, parent)
    ? undefined
    : `${entry}, whose plural rules differ: its translations would select other arms`;
}

// Whether two locales select the same plural category for every count, cardinal and ordinal, by counts that tell a
// language's rules apart: CLDR's rules turn on the integer's last two digits, on zero, on a million and on a fraction.
// Of all the regions and scripts of one language, only `pt` and `pt-PT` differ (ICU 78).
function samePlurals(left: string, right: string): boolean {
  const counts = [...Array.from({ length: 101 }, (_, count) => count), 1_000_000, 0.5, 1.5];

  return (["cardinal", "ordinal"] as const).every((type) => {
    const [ours, theirs] = [new Intl.PluralRules(left, { type }), new Intl.PluralRules(right, { type })];

    return counts.every((count) => ours.select(count) === theirs.select(count));
  });
}

// The config's `inherits` as a map, or what its problem says. Absent, no locale inherits.
function parseInherits(
  fields: ReadonlyMap<string, unknown>,
  locales: ReadonlyArray<string>
):
  | { readonly _tag: "Inherits"; readonly inherits: ReadonlyMap<string, string> }
  | { readonly _tag: "Invalid"; readonly message: string } {
  const value = fields.get("inherits");

  if (value === undefined) {
    return { _tag: "Inherits", inherits: new Map() };
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { _tag: "Invalid", message: FIELD_PROBLEMS.inherits };
  }

  const inherits = new Map<string, string>();
  for (const [child, parent] of Object.entries(value)) {
    if (typeof parent !== "string") {
      return { _tag: "Invalid", message: FIELD_PROBLEMS.inherits };
    }

    inherits.set(child, parent);
  }

  const inheriting = new Set(inherits.keys());
  for (const [child, parent] of inherits) {
    const message = inheritanceProblem(child, parent, locales, inheriting);

    if (message !== undefined) {
      return { _tag: "Invalid", message };
    }
  }

  return { _tag: "Inherits", inherits };
}

/**
 * The problem with a glob that reaches outside the project root.
 *
 * @param pattern - The glob, normalized.
 * @returns What the problem says.
 */
function escapingGlob(pattern: string): string {
  return `glob ${JSON.stringify(pattern)} reaches outside the project root`;
}

/**
 * The first glob that reaches outside the project root: absolute, or climbing out with `../`.
 *
 * @param patterns - The globs, normalized.
 * @returns The first escaping glob, or undefined when none escapes.
 */
function firstEscaping(patterns: ReadonlyArray<string>): string | undefined {
  return patterns.find((pattern) => isAbsolute(pattern) || pattern.startsWith("../"));
}

/**
 * The `ConfigInvalid` problem with a config.
 *
 * @param path - The config's path, as the problem names it.
 * @param message - What is wrong.
 * @returns The problem, with the fix every config problem names.
 */
export function configInvalid(path: string, message: string): ConfigLoaded {
  return {
    _tag: "ConfigInvalid",
    problem: { code: "ConfigInvalid", message, fix: `write ${CONFIG_FILE} as ${CONFIG_EXAMPLE}`, file: path },
  };
}

/**
 * Read and parse the project config, synchronously. The read is the boundary that resolves a relative path, against
 * the working directory; every caller passes an absolute one. The file is read in the directory its root names
 * (`configLocation`), so the text and the root are one directory's.
 *
 * @param path - Path of `elmera-intl.json`, as the problems name it.
 * @returns The config, or the problem with it.
 */
export function loadConfig(path: string): ConfigLoaded {
  const location = configLocation(path);

  if (location === undefined || !existsSync(location.file)) {
    return configInvalid(path, `${path} not found`);
  }

  const { root, file } = location;

  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return configUnreadable(path, file, error instanceof Error ? error.message : String(error));
  }

  return parseConfig(text, path, root);
}

/**
 * The directory a config's path names: `dirname` of the path as spelled, so a symlinked `elmera-intl.json` keeps the
 * directory its link is in (#52's repoints, #53's replay rows c1 and c2). `configLocation` and the Effect readers'
 * `readConfigLocation` (project-config-read.ts) resolve it through its links.
 *
 * @param path - Path of `elmera-intl.json`, relative paths from the working directory.
 * @returns The directory, absolute and lexical.
 */
export function configDirectory(path: string): string {
  return dirname(resolve(path));
}

/** Where a config is read: its root, and the file read for it, in that directory. */
export type ConfigLocation = {
  /** The directory the config's relative paths resolve from. */
  readonly root: string;
  /** The config's file in `root`: its base name, which the read follows when it is a link. */
  readonly file: string;
};

/**
 * Where a config is read once its directory is resolved: the file by its base name in that directory, so the text a
 * read returns is the file in the directory the root names, never another's through a link repointed between the
 * lookup and the read. A symlinked `elmera-intl.json` is that link, which the read follows to its target.
 *
 * @param root - The config's directory, resolved.
 * @param path - Path of `elmera-intl.json`, relative paths from the working directory.
 * @returns The root and the file.
 */
export function configIn(root: string, path: string): ConfigLocation {
  return { root, file: join(root, basename(resolve(path))) };
}

/**
 * Where a config is read, synchronously: its root, the directory its relative paths resolve from, `configDirectory`
 * resolved through its links, and the file in it (`configIn`). Every spelling of one directory (`/mnt/web ->
 * /repo/apps/web`, macOS's `/tmp` and the working directory's `/private/tmp`) reads the config one way, and a `..` in
 * `catalogs` climbs where the kernel climbs from it (#75). Resolved the hosts' way (`realPathSync`, real-path.ts), as
 * the Effect readers' `FileSystem.realPath` resolves it on Node (`NodePlatform`, project-services.ts), so the CLI, the
 * watch, `withIntl` and the Vite plugin read one root, the kernel's on POSIX, also where a link's target climbs with
 * `..` through a second link (#118).
 *
 * None when the directory does not resolve, which every reader reports as the config "not found", as Node's
 * `existsSync` answered for the path before the directory was resolved: it swallows every failure to reach a path, a
 * missing directory, a dangling or looping link and a directory on the way it may not search (`EACCES`) alike. A read
 * through the directory as written instead could follow a link repointed after the lookup failed (`ln -sfn` unlinks,
 * then links) and pair the new target's config with the link as its root. The one failure `existsSync` throws, a
 * lookup the permission model denies (`ERR_ACCESS_DENIED`), is thrown here too, so it is the crash it was.
 *
 * @param path - Path of `elmera-intl.json`, relative paths from the working directory.
 * @returns The root, absolute, and the file; none when the directory does not resolve.
 */
export function configLocation(path: string): ConfigLocation | undefined {
  let root: string;
  try {
    root = realPathSync(configDirectory(path));
  } catch (error) {
    // Node's permission model refusing the lookup: the one failure existsSync throws rather than answers as absent.
    if (error instanceof Error && "code" in error && error.code === "ERR_ACCESS_DENIED") {
      throw error;
    }

    return undefined;
  }

  return configIn(root, path);
}

/**
 * The problem with a config whose file exists but could not be read (a directory, no permission): "not JSON", as it
 * was when the read and the parse shared one try, so the CLI's output stays as it was. The read's error names the file
 * as read, in the resolved directory (`configIn`); the problem names it as the caller spelled it.
 *
 * @param path - Path of `elmera-intl.json`, as the problems name it.
 * @param file - The file read for it (`ConfigLocation.file`).
 * @param message - The read's error message.
 * @returns The problem.
 */
export function configUnreadable(path: string, file: string, message: string): ConfigLoaded {
  // A replacement function, not a string: a string's `$&` or `$1` in the caller's path would be expanded.
  return configInvalid(path, `not JSON: ${message.replaceAll(`'${file}'`, () => `'${path}'`)}`);
}

/**
 * Parse the project config from the file's text.
 *
 * @param text - The content of `elmera-intl.json`.
 * @param path - Its path as the user supplied it: the problems name it verbatim.
 * @param root - The absolute directory holding it, which the config's paths are relative to. The read boundary
 *   resolves it, so the result is a function of the arguments alone, never of the working directory.
 * @returns The config, or the problem with it.
 */
export function parseConfig(text: string, path: string, root: string): ConfigLoaded {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return configInvalid(path, `not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (typeof raw !== "object" || raw === null) {
    return configInvalid(path, "not a JSON object");
  }

  const fields = new Map<string, unknown>(Object.entries(raw));
  // Normalized once here so `./src/**` matches `src/page.ts` wherever membership is decided (isProjectSource).
  const include = stringListField(fields, "include")?.map((pattern) => posix.normalize(pattern));
  const exclude = fields.has("exclude")
    ? stringListField(fields, "exclude")?.map((pattern) => posix.normalize(pattern))
    : [];
  const locales = stringListField(fields, "locales");
  const catalogs = fields.get("catalogs");
  const formats = fields.get("formats");

  if (include === undefined || include.length === 0) {
    return configInvalid(path, FIELD_PROBLEMS.include);
  }

  if (exclude === undefined) {
    return configInvalid(path, FIELD_PROBLEMS.exclude);
  }

  const escaping = firstEscaping([...include, ...exclude]);

  if (escaping !== undefined) {
    return configInvalid(path, escapingGlob(escaping));
  }

  if (locales === undefined || locales.length === 0) {
    return configInvalid(path, FIELD_PROBLEMS.locales);
  }

  if (typeof catalogs !== "string" || !catalogs.includes("{locale}") || !catalogs.endsWith(".po")) {
    return configInvalid(path, FIELD_PROBLEMS.catalogs);
  }

  if (formats !== undefined && (typeof formats !== "string" || !FORMATS_MODULE.test(formats))) {
    return configInvalid(path, FIELD_PROBLEMS.formats);
  }

  const shared = sharedCatalogPath(catalogs, locales);

  if (shared !== undefined) {
    return configInvalid(path, shared);
  }

  const inheritance = parseInherits(fields, locales);

  if (inheritance._tag === "Invalid") {
    return configInvalid(path, inheritance.message);
  }

  return {
    _tag: "Config",
    config: {
      root,
      include,
      exclude,
      catalogs,
      locales,
      inherits: inheritance.inherits,
      // resolve, not join: an absolute formats path stays as written; the root is absolute, so no working directory.
      // The exception is win32's drive-relative form (`D:formats.ts`), which resolves against that drive's working
      // directory, as it always has: node:path has no cwd-free reading of it, and rejecting it would refuse configs
      // that load today.
      formats: formats === undefined ? undefined : resolve(root, formats),
    },
  };
}

function stringListField(fields: ReadonlyMap<string, unknown>, name: string): Array<string> | undefined {
  const value = fields.get(name);

  if (!Array.isArray(value)) {
    return undefined;
  }

  const items: Array<unknown> = value;

  return items.every((item): item is string => typeof item === "string") ? items : undefined;
}
