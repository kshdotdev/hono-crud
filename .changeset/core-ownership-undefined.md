---
'hono-crud': patch
---

`requireOwnership` and `requireOwnershipOrRole` accept an extractor that returns `undefined`. Since hono 4.12, `c.req.param(key)` on a context without a typed path is `string | undefined`, so the documented `requireOwnership((ctx) => ctx.req.param('id'))` stopped compiling. `undefined` never matches the user, so access is denied (403), or falls through to the role check in `requireOwnershipOrRole`.

The `@hono/zod-openapi` dependency moves to `^1.6.4` (from `^1.2.0`); the hono and zod peer ranges are unchanged.
