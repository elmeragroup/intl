import { symlinkSync, writeFileSync } from "node:fs";
import { describe, expect } from "vitest";

import { apply, cli, HELLO, it, PATCH_FIX, patchText, unknownProblem, utf8 } from "./apply-project";

// Unit under test: `elmera-intl apply --json`'s reading of its patch: its grammar, its encoding, member names held
// twice and their order, from a file or standard input. Oracle: the documents written out by hand from the plan's
// contract (`.ref/agentic-intl/plan.md`, "PR 5"), for the fixture project of `apply-project.ts`.
describe("apply's patch input", () => {
  // A refusal is the envelope alone, as the to-do list's is: nothing was judged.
  it("refuses a patch of the wrong shape with the envelope alone", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const run = await cli(project, ["apply", "--json"], { stdin: [utf8("[]")] });

    expect(run).toStrictEqual({
      code: 1,
      stdout: `{
  "schemaVersion": 1,
  "ok": false,
  "problems": [
    {
      "code": "PatchInvalid",
      "message": "the patch does not parse: Expected object",
      "fix": "write the patch as { \\"schemaVersion\\": 1, \\"locale\\": \\"nb\\", \\"translations\\": { \\"<wire key>\\": \\"<text>\\" | { \\"text\\": \\"<text>\\", \\"basis\\": \\"<basis>\\" } | { \\"same\\": true } } }; \`elmera-intl explain agents\` describes it"
    }
  ]
}
`,
      stderr: "",
    });
  });

  // Every way a patch is malformed, each a PatchInvalid refusal (the envelope alone) naming what is wrong.
  it.for([
    ["not JSON", "{", '"message": "the patch does not parse: Expected a valid JSON string"'],
    // JSON.parse keeps the last of two members with one name: read so, this patch would write the ja catalog.
    [
      "the locale named twice",
      `{"schemaVersion":1,"locale":"nb","locale":"ja","translations":{"${HELLO}":"Hei {name}"}}`,
      '"message": "the patch names the member \\"locale\\" twice"',
    ],
    [
      "a wire key named twice",
      `{"schemaVersion":1,"locale":"nb","translations":{"${HELLO}":"Hei {name}","${HELLO}":"Hallo {name}"}}`,
      `"message": "the patch names the member \\"${HELLO}\\" twice at [\\"translations\\"]"`,
    ],
    [
      "an unknown field",
      '{"schemaVersion":1,"locale":"nb","translations":{},"extra":1}',
      '"message": "the patch does not parse: Expected no excess property at [\\"extra\\"]"',
    ],
    [
      "no schemaVersion",
      '{"locale":"nb","translations":{}}',
      '"message": "the patch does not parse: Missing key at [\\"schemaVersion\\"]"',
    ],
    [
      "an empty locale",
      '{"schemaVersion":1,"locale":"","translations":{}}',
      '"message": "the patch does not parse: Expected a value with a length of at least 1 at [\\"locale\\"]"',
    ],
    [
      "no translations",
      '{"schemaVersion":1,"locale":"nb"}',
      '"message": "the patch does not parse: Missing key at [\\"translations\\"]"',
    ],
    [
      "a text without its basis",
      `{"schemaVersion":1,"locale":"nb","translations":{"${HELLO}":{"text":"Hei {name}"}}}`,
      `"message": "the patch does not parse: Missing key at [\\"translations\\"][\\"${HELLO}\\"][\\"basis\\"]"`,
    ],
    // A Schema union reports the last form it tried: the wording is effect's, the path names the value.
    [
      "same that is not true",
      `{"schemaVersion":1,"locale":"nb","translations":{"${HELLO}":{"same":false}}}`,
      `at [\\"translations\\"][\\"${HELLO}\\"][\\"same\\"]"`,
    ],
  ] as const)("refuses a patch with %s", async ([, text, message], { project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const before = project.read("messages/nb.po");
    const { code, stdout } = await cli(project, ["apply", "--json"], { stdin: [utf8(text)] });

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      schemaVersion: 1,
      ok: false,
      problems: [{ code: "PatchInvalid" }],
    });
    expect(stdout.match(/^ {2}"\w+"/gmu)).toEqual(['  "schemaVersion"', '  "ok"', '  "problems"']);
    expect(stdout).toContain(message);
    expect(project.read("messages/nb.po")).toBe(before);
  });

  // Results follow the patch's text: an all-digit wire key after another stays after it (an object's own keys would put
  // it first).
  it("reports entries in the patch's textual order, all-digit wire keys included", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);

    expect(
      await apply(project, '{"schemaVersion":1,"locale":"nb","translations":{"zzzzzzz":"a","1234567":"b"}}')
    ).toStrictEqual({
      code: 1,
      document: {
        schemaVersion: 1,
        ok: false,
        problems: [],
        applied: [],
        unchanged: [],
        rejected: [
          { wire: "zzzzzzz", problems: [unknownProblem("zzzzzzz")] },
          { wire: "1234567", problems: [unknownProblem("1234567")] },
        ],
      },
    });
  });

  // A patch file is read in the working directory; one that is missing is the patch's problem, naming the file.
  it("reads a patch file, and refuses one it cannot read", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    project.write("patch.json", patchText("nb", { [HELLO]: "Hei {name}" }));
    const applied = await cli(project, ["apply", "patch.json", "--json"]);
    expect(JSON.parse(applied.stdout)).toMatchObject({ ok: true, applied: [HELLO] });

    const missing = await cli(project, ["apply", "missing.json", "--json"]);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout)).toStrictEqual({
      schemaVersion: 1,
      ok: false,
      problems: [
        {
          code: "PatchInvalid",
          message: `the patch cannot be read: ENOENT: no such file or directory, open '${project.path("missing.json")}'`,
          fix: PATCH_FIX,
          file: "missing.json",
        },
      ],
    });
  });

  // A patch is JSON, so UTF-8 text: bytes in another encoding are refused, never written as U+FFFD. Latin-1 `å` is the
  // lone byte 0xE5 and Windows-1252 `é` the lone byte 0xE9, neither a UTF-8 sequence (each needs two bytes there).
  it.for([
    ["Latin-1 `På plass` on standard input", "-", "P\u00E5 plass", undefined],
    ["Windows-1252 `Café` in a file", "patch.json", "Caf\u00E9", "patch.json"],
  ] as const)("refuses %s as PatchInvalid, writing nothing", async ([, from, text, file], { project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const before = project.read("messages/nb.po");
    // Each character below U+0100 as its one Latin-1 byte, as Latin-1 and Windows-1252 both encode these two.
    const bytes = Uint8Array.from(
      patchText("nb", { [HELLO]: text }),
      (character) => character.codePointAt(0) ?? 0
    );
    expect(bytes).toContain(text.endsWith("plass") ? 0xe5 : 0xe9);

    if (file !== undefined) {
      writeFileSync(project.path(file), bytes);
    }

    const run = await cli(project, ["apply", from, "--json"], { stdin: file === undefined ? [bytes] : [] });

    expect(run).toStrictEqual({
      code: 1,
      stdout: `${JSON.stringify(
        {
          schemaVersion: 1,
          ok: false,
          problems: [
            {
              code: "PatchInvalid",
              message: "the patch is not UTF-8 text: save it as UTF-8",
              fix: PATCH_FIX,
              // JSON.stringify drops an undefined field: standard input names no file.
              file,
            },
          ],
        },
        null,
        2
      )}\n`,
      stderr: "",
    });
    expect(project.read("messages/nb.po")).toBe(before);
  });

  // A patch nested deeper than the call stack holds is still read: 8,000 arrays around an object naming a member twice
  // is that duplicate's refusal, at its path; 5,500 objects under an unknown member is that member's refusal. Each is a
  // PatchInvalid (exit 1), never a RangeError's crash.
  it.for([
    [
      "8,000 arrays around a member named twice",
      `"extra":${"[".repeat(8000)}{"a":1,"a":2}${"]".repeat(8000)}`,
      `the patch names the member "a" twice at ["extra"]${"[0]".repeat(8000)}`,
    ],
    [
      "5,500 objects under an unknown member",
      `"extra":${'{"x":'.repeat(5500)}1${"}".repeat(5500)}`,
      'the patch does not parse: Expected no excess property at ["extra"]',
    ],
  ] as const)("refuses a patch nesting %s", async ([, member, message], { project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const text = `{"schemaVersion":1,"locale":"nb","translations":{},${member}}`;
    const { code, stdout } = await cli(project, ["apply", "--json"], { stdin: [utf8(text)] });

    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toStrictEqual({
      schemaVersion: 1,
      ok: false,
      problems: [{ code: "PatchInvalid", message, fix: PATCH_FIX }],
    });
  });

  // A patch path is read as the kernel resolves it: the link before a `..` is followed first. With
  // `stage/current -> ../work/inner`, `stage/current/../patch.json` names `work/patch.json` (an nb fill), not
  // `stage/patch.json` (a ja patch, whose fill ja's catalog would take). Oracle: the contract by hand: the nb fill is
  // applied, and ja's catalog keeps its bytes.
  it("reads a patch path through a link before its ..", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    const ja = project.read("messages/ja.po");
    project.write("work/inner/.keep", "");
    project.write("work/patch.json", patchText("nb", { [HELLO]: "Hei {name}" }));
    project.write("stage/patch.json", patchText("ja", { [HELLO]: "こんにちは {name}" }));
    symlinkSync("../work/inner", project.path("stage/current"));
    const run = await cli(project, ["apply", "stage/current/../patch.json", "--json"]);

    expect(JSON.parse(run.stdout)).toMatchObject({ ok: true, applied: [HELLO] });
    expect(project.read("messages/ja.po")).toBe(ja);
    expect(project.read("messages/nb.po")).toContain('msgstr "Hei {name}"');
  });

  // A byte order mark before the JSON (as some Windows editors save) is dropped, from a file as from standard input.
  it("reads a patch that starts with a byte order mark", async ({ project }) => {
    expect((await cli(project, ["extract"])).code).toBe(0);
    writeFileSync(project.path("patch.json"), `\uFEFF${patchText("nb", { [HELLO]: "Hei {name}" })}`);

    expect(JSON.parse((await cli(project, ["apply", "patch.json", "--json"])).stdout)).toMatchObject({
      ok: true,
      applied: [HELLO],
    });
  });
});
