# @scritto/core

## 0.1.1

### Patch Changes

- adeaee8: Fix words and values colliding while a `<scritto-flow>` rewraps. A `<scritto-text>` that changes line is now handed off between two ghosts the way a word is, instead of jumping. Every animation in one update starts on the same clock, so a kept run and the flow's slide stay locked together. A new `commit` phase of `scrittochange`, between `before` and `after`, is where a page may change the layout around a value and have both the host and the flow see it. Ghosts travel with their nearest neighbour on the line and fade at the text rather than a flow's padding, a flow's shrink band fades before the next word instead of over it, a value widening in a flow takes the pace its arriving ink needs, and a kept run no longer slides over the ink leaving from under it.
- 2e7ba24: Keep a run that travels only when it starts a word in both values, so swapping one word for another ('home' to 'penthouse') no longer slides letters out of the middle of a word.
