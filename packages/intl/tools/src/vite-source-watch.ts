// Rolldown's addWatchFile watches a directory recursively, even where the extractor would prune it. Instead,
// compare the same globs across builds and signal through a single private file outside the project.
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { glob } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

import { isCatalogTemp } from "./catalog-write";
import { isProjectSource } from "./project";
import type { ProjectConfig } from "./project-config";
import { realPathSync } from "./real-path";

/** One watch environment's signal, kept across rebuilds and removed on close. */
export function sourceWatch(signalName: string) {
  const dir = mkdtempSync(join(realPathSync(tmpdir()), "elmera-intl-"));
  const signal = join(dir, signalName);
  writeFileSync(signal, "");
  let stamp = Date.now() / 1000;
  let stop: (() => void) | undefined;

  return {
    signal,
    stop() {
      stop?.();
    },
    close() {
      stop?.();
      rmSync(dir, { recursive: true, force: true });
    },
    follow(
      config: ProjectConfig,
      outputs: ReadonlyArray<string>,
      sources: ReadonlyArray<string>,
      accepts: (path: string) => boolean,
      buildDelay: number,
      warn: (message: string) => void
    ) {
      const exclude = ["**/node_modules/**", "**/.git/**", ...config.exclude];
      for (const output of outputs) {
        const path = relative(config.root, output).split(sep).join("/");
        if (path === "") {
          return;
        }
        if (path !== ".." && !path.startsWith("../") && !isAbsolute(path)) {
          exclude.push(`${path.replaceAll(/[?*{}[\]]/gu, "[$&]")}/**`);
        }
      }
      // Use exactly the files the check registered. A separate baseline walk could miss a recreation.
      const known = new Set(sources);
      let stopped = false;
      let timer: NodeJS.Timeout;
      const poll = async () => {
        let delay = 500;
        try {
          for await (const file of glob([...config.include], { cwd: config.root, exclude })) {
            if (stopped) {
              return;
            }
            const path = join(config.root, file);
            if (
              !known.has(path) &&
              !isCatalogTemp(file) &&
              isProjectSource(config, path) &&
              statSync(path, { throwIfNoEntry: false })?.isFile() === true &&
              accepts(path)
            ) {
              // The first signal can precede the poller's baseline. Repeat until buildStart, beyond both
              // its timestamp precision and Rolldown's debounce so a repeat cannot postpone the rebuild.
              delay += buildDelay;
              stamp += 2;
              utimesSync(signal, stamp, stamp);
              break;
            }
          }
        } catch (cause) {
          if (!stopped) {
            warn(`source discovery failed: ${String(cause)}`);
          }
        }
        if (!stopped) {
          schedule(delay);
        }
      };
      const schedule = (delay: number) => {
        timer = setTimeout(() => {
          void poll();
        }, delay);
        timer.unref();
      };
      stop = () => {
        stopped = true;
        clearTimeout(timer);
      };
      schedule(500);
    },
  };
}
