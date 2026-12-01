// `pnpm tcw`: watches both of the package's programs at once, the runtime's (tsconfig.json) and the tools'
// (tools/tsconfig.json), so an edit to either tree reports where it breaks. Flags `pnpm tcw` appends reach both. The two
// watchers share the terminal; when one exits, or this process is stopped, the other is stopped with it. Stopped on
// purpose (Ctrl-C, SIGTERM), it exits 0.
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import process from "node:process";

const flags = process.argv.slice(2);
const watchers: ReadonlyArray<ChildProcess> = [[], ["-p", "tools/tsconfig.json"]].map((project) =>
  spawn("tsrs", ["--noEmit", "--watch", ...project, ...flags], { stdio: "inherit" })
);
let stoppedOnPurpose = false;

function stopAll(): void {
  for (const watcher of watchers) {
    watcher.kill();
  }
}

for (const watcher of watchers) {
  watcher.on("error", (error) => {
    console.error(`tcw: could not run tsrs: ${error.message}`);
    process.exitCode = 1;
    stopAll();
  });
  watcher.on("exit", (code) => {
    process.exitCode ??= stoppedOnPurpose ? 0 : (code ?? 1);
    stopAll();
  });
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stoppedOnPurpose = true;
    stopAll();
  });
}
