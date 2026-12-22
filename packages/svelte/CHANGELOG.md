# @scritto/svelte

## 0.1.1

### Patch Changes

- 9b9de6e: The Vue wrapper now declares every option as a prop, so `animated`, `bounce` and a partial `transition` work and clearing one no longer throws. In every wrapper, removing an option puts its default back. React and Vue escape the value they render on the server instead of injecting it as HTML. The React wrapper applies `className` on React 18, keeps rendering when a `ref` is passed on React 19, and no longer warns about layout effects during server rendering. The Svelte wrapper keeps the server's text in the tag through hydration. The React wrapper hands a `ref` its element on React 19 and loads in plain Node. Vue and Solid builds bring in the styles that hold a value on one line before its script runs.
- Updated dependencies [4471cd0]
- Updated dependencies [adeaee8]
- Updated dependencies [9cd2c05]
- Updated dependencies [2e7ba24]
  - @scritto/core@0.1.1
