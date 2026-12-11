---
"@elmeragroup/intl": patch
---

Exclude both the configured and resolved output directories from Vite build watches so polling an output symlink cannot trigger a rebuild loop.
