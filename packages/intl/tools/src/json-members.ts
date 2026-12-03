// The member names of a JSON text's objects, as written: `JSON.parse` keeps the last of two members with one name and
// orders an object's integer-like names first, so a patch that names `locale` twice, or lists an all-digit wire key
// after another, would be read other than it is written. This scan sees each name once, in the text's order. It
// reads text `JSON.parse` already accepted, so it checks no syntax.
import * as Predicate from "effect/Predicate";

/** Where a member sits: the names (and array indexes) from the document's root to its object. */
export type JsonPath = ReadonlyArray<string | number>;

/** What a scan found: a name an object holds twice, or each object's member names in the text's order. */
export type JsonMembers =
  | {
      readonly _tag: "Duplicate";
      /** The object holding the name twice. */
      readonly path: JsonPath;
      /** The name, decoded (`"locale"` is `locale`). */
      readonly name: string;
    }
  | {
      readonly _tag: "Unique";
      /** The member names of the object at `path`, in the text's order; undefined when no object is there. */
      readonly namesAt: (path: JsonPath) => ReadonlyArray<string> | undefined;
    };

// An object's place, as one map key: the path as JSON, which no two paths share.
const pathKey = (path: JsonPath) => JSON.stringify(path);

// The JSON whitespace characters.
const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

/**
 * Scan a JSON text's objects for their member names: the first object, in the text's order, that holds one name
 * twice, or every object's names in order.
 *
 * @param text - A JSON text `JSON.parse` accepts.
 * @returns The first duplicate, or each object's names.
 */
export function scanJsonMembers(text: string): JsonMembers {
  const names = new Map<string, ReadonlyArray<string>>();
  let at = 0;
  const skip = () => {
    while (WHITESPACE.has(text.charAt(at))) {
      at += 1;
    }
  };

  // A string token at `at`, decoded, `at` left after its closing quote.
  const string = (): string => {
    const start = at;
    at += 1;
    while (text.charAt(at) !== '"') {
      at += text.charAt(at) === "\\" ? 2 : 1;
    }

    at += 1;
    const decoded: unknown = JSON.parse(text.slice(start, at));

    return Predicate.isString(decoded) ? decoded : "";
  };

  // A value at `at`, `at` left after it; the first duplicate found in it, if any.
  const value = (path: JsonPath): JsonMembers | undefined => {
    skip();
    const first = text.charAt(at);

    if (first === "{") {
      return object(path);
    }

    if (first === "[") {
      at += 1;
      skip();
      for (let index = 0; text.charAt(at) !== "]"; index += 1) {
        const found = value([...path, index]);

        if (found !== undefined) {
          return found;
        }

        skip();

        if (text.charAt(at) === ",") {
          at += 1;
        }

        skip();
      }

      at += 1;

      return undefined;
    }

    if (first === '"') {
      string();

      return undefined;
    }

    // A number, true, false or null: up to the next delimiter.
    while (at < text.length && !WHITESPACE.has(text.charAt(at)) && !",]}".includes(text.charAt(at))) {
      at += 1;
    }

    return undefined;
  };

  const object = (path: JsonPath): JsonMembers | undefined => {
    at += 1;
    const seen = new Set<string>();
    skip();
    while (text.charAt(at) !== "}") {
      skip();
      const name = string();

      if (seen.has(name)) {
        return { _tag: "Duplicate", path, name };
      }

      seen.add(name);
      skip();
      // The `:`.
      at += 1;
      const found = value([...path, name]);

      if (found !== undefined) {
        return found;
      }

      skip();

      if (text.charAt(at) === ",") {
        at += 1;
      }

      skip();
    }

    at += 1;
    // A Set iterates in insertion order: the text's.
    names.set(pathKey(path), [...seen]);

    return undefined;
  };

  return value([]) ?? { _tag: "Unique", namesAt: (path) => names.get(pathKey(path)) };
}
