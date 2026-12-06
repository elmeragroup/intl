import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import type { Buffer } from "node:buffer";
import { readFileSync, writeFileSync } from "node:fs";
import { expect } from "vitest";

import { CatalogFiles, NODE_CATALOG_FILES } from "../src/catalog-files";
import { NODE_CATALOG_WRITE_OPS, writeCatalogFile } from "../src/catalog-write";
import { projectServices } from "../src/project-services";
import { CatalogSync } from "../src/watch";
import { CONFIG, it, projectConfig } from "./watch-project";

// Unit under test: `CatalogSync.layer()` (watch.ts's sync step), built inside a span, as a host builds its runtime.
// Oracle: the contract by hand: a sync's spans belong to the sync, so the sync's own span parents under
// `CatalogSync.extract`, never under the span the layer was built in. A tracer records each span and its parent.
it("parents a sync's spans under its extract, not under the layer's build", async ({ project }) => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);

      return span;
    },
  });

  await Effect.runPromise(
    CatalogSync.use((sync) => sync.extract(projectConfig(project))).pipe(
      Effect.provide(CatalogSync.layer().pipe(Layer.provide(projectServices()))),
      Effect.withSpan("host builds its runtime"),
      Effect.provideService(Tracer.Tracer, tracer)
    )
  );
  const parentOf = (name: string) =>
    spans
      .filter((span) => span.name === name)
      .map((span) =>
        Option.match(span.parent, {
          onNone: () => "none",
          onSome: (parent) => ("name" in parent ? parent.name : "external"),
        })
      );

  expect(parentOf("elmera-intl.syncCatalogs")).toEqual(["CatalogSync.extract"]);
});

// Two catalogs as a sync reads them, which the sync's old ownership, keyed by what a catalog read as, mixed up (#145):
// a text the sync wrote to a catalog absent at the read was taken for its own on any catalog, and one written to a
// catalog was taken for its own on another that read alike. Each row: nb.po's and sv.po's bytes (none when undefined).
const READS = [
  ["both absent", undefined, undefined],
  ["both holding the same bytes", 'msgid ""\nmsgstr ""\n', 'msgid ""\nmsgstr ""\n'],
  ["nb absent, sv holding its own catalog", undefined, 'msgid ""\nmsgstr ""\n"Language: sv\\n"\n'],
] as const;

// Unit under test: `CatalogSync.layer()`'s sync of two catalogs read as each row of `READS` on Node's files, the real
// write operations wrapped at sv's `fsync`, where a translator copies nb.po, just written by this sync, over sv.po:
// between sv's flush and its rename (#145). Oracle: the contract by hand: a write is the sync's own only for the catalog
// it wrote, so sv.po holding nb's new bytes is a save since the read, which the sync never writes over. The sync ends
// superseded, having written nb alone, and sv.po keeps the copy byte for byte.
it.for(READS)(
  "supersedes a sync when another catalog's new bytes are copied over the catalog it flushes, %s",
  async ([, nbRead, svRead], { project }) => {
    project.write("elmera-intl.json", JSON.stringify({ ...CONFIG, locales: ["nb", "sv"] }));
    if (nbRead !== undefined) {
      project.write("messages/nb.po", nbRead);
    }
    if (svRead !== undefined) {
      project.write("messages/sv.po", svRead);
    }
    const nb = project.path("messages/nb.po");
    const sv = project.path("messages/sv.po");
    let copy: Buffer | undefined;
    const files = CatalogFiles.layer({
      ...NODE_CATALOG_FILES,
      write: (path, bytes, check) =>
        writeCatalogFile(
          path === sv
            ? {
                ...NODE_CATALOG_WRITE_OPS,
                fsync: (fd) => {
                  NODE_CATALOG_WRITE_OPS.fsync(fd);
                  copy = readFileSync(nb);
                  writeFileSync(sv, copy);
                },
              }
            : NODE_CATALOG_WRITE_OPS,
          path,
          bytes,
          check
        ),
    });

    const result = await Effect.runPromise(
      CatalogSync.use((sync) => sync.extract(projectConfig(project))).pipe(
        Effect.provide(CatalogSync.layer().pipe(Layer.provide(projectServices(files))))
      )
    );

    expect({
      result: result._tag === "Synced" ? { written: result.written, superseded: result.superseded } : result,
      copied: copy?.includes('msgid "Hello"'),
      sv: readFileSync(sv),
    }).toEqual({ result: { written: [nb], superseded: true }, copied: true, sv: copy });
  }
);
