// `pnpm tcw`: watches both of the package's programs at once, the runtime's (tsconfig.json) and the tools'
// (tools/tsconfig.json), so an edit to either tree reports where it breaks. The two watchers share the terminal; when
// one exits, or this process is stopped, the other is stopped with it.
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import process from "node:process";

const watchers: ReadonlyArray<ChildProcess> = [[], ["-p", "tools/tsconfig.json"]].map((project) =>
  spawn("tsrs", ["--noEmit", "--watch", ...project], { stdio: "inherit" })
);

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
    process.exitCode ??= code ?? 1;
    stopAll();
  });
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, stopAll);
}
