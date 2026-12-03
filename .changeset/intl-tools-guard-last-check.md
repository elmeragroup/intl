---
"@elmeragroup/intl": patch
---

The watch's sync checks a catalog once more right before it renames the new text onto it, after the text is flushed, so a save made while the write ran is kept and the sync runs again. One writer per catalog stays the rule: a save between that check and the rename is still lost.
