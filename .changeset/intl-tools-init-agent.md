---
"@elmeragroup/intl": minor
---

`elmera-intl init --agent` writes the translation loop for a coding agent into `AGENTS.md` beside `elmera-intl.json`, between `<!-- elmera-intl:start -->` and `<!-- elmera-intl:end -->` markers: it creates the file, appends the block, or replaces only the block on a rerun, and refuses a marker layout it cannot replace (`AgentsBlockInvalid`).
