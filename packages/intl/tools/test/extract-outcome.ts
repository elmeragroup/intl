import { extractMessages } from "../src/extract";

/**
 * The keys extraction finds in a file, for a test that expects it to pass.
 *
 * @param code - The file's source.
 * @param file - Its name, whose extension picks the parser.
 * @returns The extracted keys, in order.
 * @throws When extraction fails: the failures, joined, are the test's message.
 */
export function keys(code: string, file = "x.tsx"): Array<string> {
  const outcome = extractMessages(file, code);

  if (outcome._tag === "Failed") {
    throw new Error(outcome.failures.map((f) => f.message).join("\n"));
  }

  return outcome.messages.map((m) => m.key);
}

/**
 * The failures extraction reports for a file, for a test that expects it to fail.
 *
 * @param code - The file's source, read as `e.tsx`.
 * @returns The failure messages joined by newlines, or "no error" when it passes.
 */
export function failure(code: string): string {
  const outcome = extractMessages("e.tsx", code);

  return outcome._tag === "Failed" ? outcome.failures.map((f) => f.message).join("\n") : "no error";
}
