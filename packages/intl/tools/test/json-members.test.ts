import { describe, expect, it } from "vitest";

import type { JsonPath } from "../src/json-members";
import { scanJsonMembers } from "../src/json-members";

// What a scan found, as a test compares it: the duplicate, or the names of the objects asked about, one scan each.
function found(text: string, paths: ReadonlyArray<JsonPath> = [[]]) {
  const scans = paths.map((path) => scanJsonMembers(text, path));
  const duplicate = scans.find((members) => members._tag === "Duplicate");

  return duplicate?._tag === "Duplicate"
    ? { duplicate: duplicate.name, at: duplicate.path }
    : { names: scans.map((members) => (members._tag === "Unique" ? members.names : undefined)) };
}

// Unit under test: scanJsonMembers. Oracle: each text's members, read by hand; JSON.parse (which keeps the last of two
// members and puts integer-like names first) is what the scan must not be.
describe("scanJsonMembers", () => {
  it.for([
    ["a top-level name", '{"locale":"nb","locale":"sv"}', { duplicate: "locale", at: [] }],
    [
      "a name in translations",
      '{"translations":{"abc1234":"Hei","abc1234":"Hallo"}}',
      { duplicate: "abc1234", at: ["translations"] },
    ],
    [
      "a name nested deeper, past an array",
      '{"a":[1,{"b":{"c":1,"c":2}}]}',
      { duplicate: "c", at: ["a", 1, "b"] },
    ],
    [
      "an escaped spelling of the same name",
      '{"locale":"nb","\\u006Cocale":"sv"}',
      { duplicate: "locale", at: [] },
    ],
    [
      "the first duplicate in the text's order",
      '{"x":{"a":1,"a":2},"y":1,"y":2}',
      { duplicate: "a", at: ["x"] },
    ],
  ] as const)("finds %s held twice", ([, text, expected]) => {
    expect(found(text)).toStrictEqual(expected);
  });

  it.for([
    ["a name inside a string value", '{"a":"\\"a\\":1","b":"a"}', [[]], [["a", "b"]]],
    ["one name in two objects", '{"a":{"x":1},"b":{"x":2}}', [["a"], ["b"]], [["x"], ["x"]]],
    [
      "all-digit names after another, in the text's order",
      ' { "translations" : { "zzzzzzz" : "a" , "1234567" : "b" , "0000001" : [ ] } } ',
      [["translations"]],
      [["zzzzzzz", "1234567", "0000001"]],
    ],
    ["an empty object and literals", '{"a":{},"b":[true,false,null,-1.5e3]}', [[], ["a"]], [["a", "b"], []]],
  ] as const)("finds no duplicate in %s, and gives the names in order", ([, text, paths, names]) => {
    expect(found(text, paths)).toStrictEqual({ names });
  });

  // Nesting the call stack could not hold: 8,000 arrays around an object holding a name twice, and 5,500 objects with
  // nothing held twice. The scan keeps its own stack, so it reports the duplicate at its path (8,000 indexes 0), and
  // gives the ordered object's names past the nesting.
  it("scans a text nested past the call stack's depth", () => {
    const arrays = 8000;
    expect(found(`${"[".repeat(arrays)}{"a":1,"a":2}${"]".repeat(arrays)}`)).toStrictEqual({
      duplicate: "a",
      at: Array.from({ length: arrays }, () => 0),
    });

    const objects = 5500;
    expect(
      found(`{"extra":${'{"x":'.repeat(objects)}1${"}".repeat(objects)},"translations":{"b":1,"a":2}}`, [
        ["translations"],
      ])
    ).toStrictEqual({ names: [["b", "a"]] });
  });
});
