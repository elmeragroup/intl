// Type-checks the package's runtime, then its tools (tools/tsconfig.json: their source, tests, bench and bin shim), then
// the runtime's source against its ES2022 floor (tsconfig.floor.json). Flags that `pnpm type-check` appends reach the
// runtime's and the tools' runs; a failure of the floor's run prints its fix.
import { spawnSync } from "node:child_process";

function tsrs(args: ReadonlyArray<string>): number {
  const run = spawnSync("tsrs", ["--noEmit", ...args], { stdio: "inherit" });

  if (run.error !== undefined) {
    console.error(`type-check: could not run tsrs: ${run.error.message}`);
  }

  return run.status ?? 1;
}

const flags = process.argv.slice(2);
const runtimeStatus = tsrs(flags);
const toolsStatus = tsrs(["-p", "tools/tsconfig.json", ...flags]);
const packageStatus = runtimeStatus === 0 ? toolsStatus : runtimeStatus;
const floorStatus = packageStatus === 0 ? tsrs(["-p", "tsconfig.floor.json"]) : 0;

if (floorStatus !== 0) {
  console.error(
    "The runtime's floor is ES2022 (tsconfig.floor.json): replace the call above with an ES2022 equivalent, such as a copy then sort() for toSorted(), and never raise the lib."
  );
}

process.exitCode = packageStatus === 0 ? floorStatus : packageStatus;
