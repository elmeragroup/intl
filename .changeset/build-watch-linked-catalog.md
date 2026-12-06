---
"@elmeragroup/intl": patch
---

`vite build --watch` now rebuilds when an editor saves a catalog reached through a symbolic link by renaming a file over the link, which replaces the link and leaves its target as it was. Before, that save went unseen, and the next rebuild failed with `elmera-intl: shared/nb.po is not a configured catalog`, naming the link's former target. `intlCatalogs()` now keeps a relative or absolute (aliased) import of a linked catalog at the link's own path in a build watch, and `intl()`'s check also watches a configured catalog that is a link at its own path. On macOS, the native watcher still reports no rename over a link for any module: set the build watch to poll. A root-relative, bare or tsconfig-path catalog import keeps Vite's resolution, so restart the watch after such a rename. In a build watch, a plugin that remaps a linked catalog import must be listed before `intlCatalogs()`.
