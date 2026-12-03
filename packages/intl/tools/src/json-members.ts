// The member names of a JSON text's objects, as written: `JSON.parse` keeps the last of two members with one name and
// orders an object's integer-like names first, so a patch that names `locale` twice, or lists an all-digit wire key
// after another, would be read other than it is written. This scan sees each name once, in the text's order. It
// reads text `JSON.parse` already accepted, so it checks no syntax. It walks with a stack of its own, not the call
// stack, so a text nested as deep as `JSON.parse` takes is scanned too.
import * as Predicate from "effect/Predicate";

/** Where a member sits: the names (and array indexes) from the document's root to its object. */
export type JsonPath = ReadonlyArray<string | number>;

/** What a scan found: a name an object holds twice, or the member names of the object it was asked to order. */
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
      /** The member names of the object at the path asked about, in the text's order; undefined when none is there. */
      readonly names: ReadonlyArray<string> | undefined;
    };

/** An object or array the scan is inside: the names it has seen, or the index it is at. */
type Frame =
  | {
      readonly _tag: "Object";
      /** Its names so far; a Set iterates in insertion order, the text's. */
      readonly seen: Set<string>;
      /** The name of the member whose value the scan is in. */
      name: string;
    }
  | {
      readonly _tag: "Array";
      /** The index of the element the scan is in. */
      index: number;
    };

// The JSON whitespace characters.
const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

// The path to the value the innermost of `frames` is in: each frame's member name or index.
const pathOf = (frames: ReadonlyArray<Frame>): JsonPath =>
  frames.map((frame) => (frame._tag === "Object" ? frame.name : frame.index));

// Whether two paths are one.
const samePath = (left: JsonPath, right: JsonPath) =>
  left.length === right.length && left.every((step, index) => step === right[index]);

/**
 * Scan a JSON text's objects for their member names: the first object, in the text's order, that holds one name
 * twice, or the names of the object at `ordered`, in order. A path is built only for the duplicate it reports, and to
 * compare with `ordered` an object as deep as it.
 *
 * @param text - A JSON text `JSON.parse` accepts.
 * @param ordered - The path of the object whose names the scan gives in order.
 * @returns The first duplicate, or the ordered object's names.
 */
export function scanJsonMembers(text: string, ordered: JsonPath): JsonMembers {
  const frames: Array<Frame> = [];
  let names: ReadonlyArray<string> | undefined;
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

  // A member's name at `at`, and the `:` after it, into the object `frame`; the duplicate, when the object holds it.
  const member = (frame: Extract<Frame, { readonly _tag: "Object" }>): JsonMembers | undefined => {
    skip();
    const name = string();

    if (frame.seen.has(name)) {
      return { _tag: "Duplicate", path: pathOf(frames.slice(0, -1)), name };
    }

    frame.seen.add(name);
    frame.name = name;
    skip();
    // The `:`.
    at += 1;

    return undefined;
  };

  for (;;) {
    // A value at `at`: an object or array opens a frame, and its first member or element is the next value.
    skip();
    const first = text.charAt(at);

    if (first === "{" || first === "[") {
      at += 1;
      skip();
      const empty = text.charAt(at) === (first === "{" ? "}" : "]");
      const frame: Frame =
        first === "{" ? { _tag: "Object", seen: new Set(), name: "" } : { _tag: "Array", index: 0 };
      frames.push(frame);

      if (!empty) {
        const found = frame._tag === "Object" ? member(frame) : undefined;

        if (found !== undefined) {
          return found;
        }

        continue;
      }
    } else if (first === '"') {
      string();
    } else {
      // A number, true, false or null: up to the next delimiter.
      while (at < text.length && !WHITESPACE.has(text.charAt(at)) && !",]}".includes(text.charAt(at))) {
        at += 1;
      }
    }

    // After a value: close each object or array it ends, then step to the next member or element.
    for (;;) {
      const frame = frames.at(-1);

      if (frame === undefined) {
        return { _tag: "Unique", names };
      }

      skip();

      if (text.charAt(at) === ",") {
        at += 1;

        if (frame._tag === "Array") {
          frame.index += 1;
          break;
        }

        const found = member(frame);

        if (found !== undefined) {
          return found;
        }

        break;
      }

      // The `}` or `]`.
      at += 1;
      frames.pop();

      if (frame._tag === "Object" && frames.length === ordered.length && samePath(pathOf(frames), ordered)) {
        names = [...frame.seen];
      }
    }
  }
}
