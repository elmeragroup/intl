# AgentsBlockInvalid

`AGENTS.md` beside `elmera-intl.json` holds the elmera-intl block's markers in a layout `elmera-intl init --agent` cannot replace, or is not UTF-8 text.

## What it means

`init --agent` keeps its block between two markers, `<!-- elmera-intl:start -->` and `<!-- elmera-intl:end -->`. A marker counts only as a line of its own, whitespace around it aside; a marker mentioned inside other text (a backticked `<!-- elmera-intl:start -->` in prose) is ordinary text. It replaces only what lies between exactly one start marker line and exactly one end marker line after it, and appends the block to a file that holds neither. This problem says which other layout the file has: a marker twice, a start marker without an end marker or the reverse, or the end marker before the start marker. Or the file is not UTF-8 text (a Latin-1 or Windows-1252 file, say), which `init --agent` cannot rewrite without changing its bytes.

## Why it fails

With any other layout there is no one span that is the block. Replacing a guess could overwrite text the user or another tool wrote, and appending another block would leave two sets of instructions. So the file is left untouched, and the JSON document is the envelope alone (`ok: false` and this problem).

## Fix

Save `AGENTS.md` as UTF-8 if it is in another encoding. Edit it so that it holds one `<!-- elmera-intl:start -->` line before one `<!-- elmera-intl:end -->` line around the block, or remove every marker and the old block's text to have the block appended again. Then run `elmera-intl init --agent` again.
