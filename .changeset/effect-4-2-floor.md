---
"@elmeragroup/intl": minor
---

The optional peer `effect` is now `^4.2.0` (was `^4.1.3`), the floor the coming `effect/ui` integration needs, and the tools bundle `effect` and `@effect/platform-node-shared` 4.2.0. This is a breaking change for an app with effect 4.1 installed, whichever subpaths it imports: an optional peer's range still applies whenever the peer is installed, so an `effect` below 4.2.0 is a peer conflict, which npm can refuse (`ERESOLVE`) and pnpm reports as a warning, or as an error with `strictPeerDependencies`. Upgrade `effect` to `^4.2.0`. An app with no `effect` installed is unaffected.
