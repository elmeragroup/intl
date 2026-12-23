import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

import type { Catalog } from "@elmeragroup/intl/core";
import { loadIntlConfig } from "@elmeragroup/intl/start";

import { formats } from "./intl/formats";

// The root loader's config, with the request locale's catalog.
export const getIntlConfig = createServerFn({ method: "GET" }).handler(() =>
  loadIntlConfig(
    {
      resolveLocale: (request) =>
        /(?:^|;\s*)locale=(en|nb-x-guen)(?:;|$)/u.exec(request.headers.get("cookie") ?? "")?.[1] ?? "nb",
      resolveTimeZone: () => "Europe/Oslo",
      formats,
      loadCatalog: async (locale): Promise<Catalog> => {
        switch (locale) {
          case "nb":
            return (await import("./intl/nb.po")).default;
          case "nb-x-guen":
            return (await import("./intl/nb-x-guen.po")).default;
          default:
            return (await import("./intl/nb.po?source")).default;
        }
      },
    },
    getRequest()
  )
);

// A plain server function called from the browser. It takes no input: its validator method is `.validator` on the
// catalog's @tanstack/react-start and `.inputValidator` on the floors catalog's, so one source runs on both.
export const ping = createServerFn({ method: "POST" }).handler(() => "pong kari");
