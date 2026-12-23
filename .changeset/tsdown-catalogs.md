---
"@elmeragroup/intl": minor
---

`intlCatalogs()` from `/vite` now also compiles `*.po` imports on plain Rolldown, so a server or library built with tsdown can use it: `plugins: [intlCatalogs()]` in `tsdown.config.ts`. Before, it threw `Cannot destructure property 'config' of 'this.environment'`. It reads `elmera-intl.json` from the build's `cwd`, compiles each catalog (and `?source`) with the config's `formats`, fails the build on a PO that does not compile, and rebuilds `tsdown --watch` on a save of a PO, the config or the formats module. No Vite needs to be installed. Builds in different directories each need an `intlCatalogs()` of their own; one they share fails the build, naming the directories. On Vite and Vitest it behaves as before.
