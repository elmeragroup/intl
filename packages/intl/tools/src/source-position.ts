// Maps an offset in compiled code back to a line and column in the source it came from, through the compiler's
// source map, so a failure found in compiled JSX points at what the author wrote.
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";

/** A 1-based line and 0-based column (the ESLint/oxlint convention). */
export type SourcePosition = { readonly line: number; readonly column: number };

/**
 * The positions of offsets in one text, by an index of its line starts built once: each lookup is a binary search, so
 * mapping every message of a file costs the file's length once, not once per message.
 *
 * @param text - The text.
 * @returns A function from a UTF-16 offset into the text to its line (1-based) and column (0-based).
 */
export function positionsIn(text: string): (offset: number) => SourcePosition {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
    starts.push(at + 1);
  }

  return positionsFrom(starts);
}

// ECMAScript's line terminators, a CRLF as one: how an editor and oxlint count the lines of source as written, which a
// failure read from the source reports against. The compiled code's index, positionsIn, counts LF only.
const LINE_TERMINATOR = /\r\n|[\n\r\u2028\u2029]/gu;

/**
 * The positions of offsets in source as written, its lines broken at every ECMAScript line terminator (LF, CR, CRLF,
 * U+2028 and U+2029), by an index of its line starts built once.
 *
 * @param text - The source.
 * @returns A function from a UTF-16 offset into the source to its line (1-based) and column (0-based).
 */
export function sourcePositionsIn(text: string): (offset: number) => SourcePosition {
  const starts = [0];
  for (const terminator of text.matchAll(LINE_TERMINATOR)) {
    starts.push(terminator.index + terminator[0].length);
  }

  return positionsFrom(starts);
}

// The lookup over an ascending index of line starts.
function positionsFrom(starts: ReadonlyArray<number>): (offset: number) => SourcePosition {
  return (offset) => {
    // The last line start at or before the offset.
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;

      if ((starts[middle] ?? 0) <= offset) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }

    return { line: low + 1, column: offset - (starts[low] ?? 0) };
  };
}

/**
 * Build a mapper from compiled-code positions to source positions.
 *
 * @param mappings - The source map's `mappings` field (one source, as a single-file compiler emits).
 * @returns A function from a compiled position to the source position of the nearest segment at or before it on that
 *   line, or `undefined` when there is none or it maps to no source.
 */
export function createSourceMapper(
  mappings: string
): (generated: SourcePosition) => SourcePosition | undefined {
  const map = new TraceMap({ version: 3, sources: [""], names: [], mappings });

  return (generated) => {
    const { line, column } = originalPositionFor(map, generated);

    return line === null ? undefined : { line, column };
  };
}
