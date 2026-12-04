// The entry point, run as written by Node (`node src/main.ts`): serves the app on PORT over the client bundle
// `vite build` wrote to dist, until SIGINT or SIGTERM.
import * as NodeRuntime from "@effect/platform-node-shared/NodeRuntime";
import * as Layer from "effect/Layer";

import { appLayer } from "./server.ts";

Layer.launch(appLayer(new URL("../dist/", import.meta.url))).pipe(NodeRuntime.runMain);
