---
"@scritto/react": patch
"@scritto/vue": patch
"@scritto/svelte": patch
"@scritto/solid": patch
---

Every option is now passed to the element as a prop, so partial transitions keep the default easing and clearing an option puts its default back. Values rendered on the server are escaped instead of injected as HTML, and the React wrapper applies `className`, keeps rendering when a ref is passed and no longer warns about layout effects during server rendering. The live counter server now recovers on the next request if Redis is unavailable when it first starts.
