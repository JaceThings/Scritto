---
"@scritto/core": patch
---

Fix words overlapping and vanishing while a `<scritto-flow>` changes, at any alignment. A word that changes line now leaves through the end of its line and arrives from behind the start of the next, each held to its own line's edges, instead of fading out on the way. The flow's height eases as a line comes or goes, so what follows no longer jumps. A flow aligned to its end holds its values to that edge as they roll, and a shrinking value's clip edge is feathered only while ink crosses it. A value outside a flow clears its old ink before the new ink shows. A value that wraps inside itself is no longer forced onto one line: its words move with the lines they are on, and any that change pass through the line's ends or roll in place. An inline value that does not change now slides with its line instead of jumping ahead of it.
