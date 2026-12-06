---
'@hono-crud/scalar': patch
---

`@scalar/hono-api-reference` moves to `^0.12.30` (from `^0.9.19`). It requires hono `^4.12.5`, so this package's hono peer range moves from `>=4.11.7 <5` to `>=4.12.5 <5`: upgrade hono if you are on 4.11. Scalar 0.12 also declares `engines.node >= 22` (a warning on Node 20). `scalarUI()` options render as before.
