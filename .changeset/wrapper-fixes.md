---
"@scritto/react": patch
"@scritto/vue": patch
"@scritto/svelte": patch
"@scritto/solid": patch
---

The Vue wrapper now declares every option as a prop, so `animated`, `bounce` and a partial `transition` work and clearing one no longer throws. In every wrapper, removing an option puts its default back. React and Vue escape the value they render on the server instead of injecting it as HTML. The React wrapper applies `className` on React 18, keeps rendering when a `ref` is passed on React 19, and no longer warns about layout effects during server rendering.
