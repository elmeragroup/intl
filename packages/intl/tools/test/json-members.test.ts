import { describe, expect, it } from "vitest";

import type { JsonPath } from "../src/json-members";
import { scanJsonMembers } from "../src/json-members";

// What a scan found, as a test compares it: the duplicate, or the names of the objects asked about.
function found(text: string, paths: ReadonlyArray<JsonPath> = [[]]) {
  const members = scanJsonMembers(text);

  return members._tag === "Duplicate"
    ? { duplicate: members.name, at: members.path }
    : { names: paths.map((path) => members.namesAt(path)) };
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
    ["an escaped spelling of the same name", '{"locale":"nb","\\u006Cocale":"sv"}', { duplicate: "locale", at: [] }],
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
});
