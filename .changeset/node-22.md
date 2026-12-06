---
'hono-crud': patch
'@hono-crud/cache': patch
'@hono-crud/drizzle': patch
'@hono-crud/idempotency': patch
'@hono-crud/mcp': patch
'@hono-crud/memory': patch
'@hono-crud/prisma': patch
'@hono-crud/rate-limit': patch
'@hono-crud/scalar': patch
'@hono-crud/swagger': patch
---

Node.js 20 is no longer supported (it reached end-of-life in April 2026): `engines.node` moves from `>=20.19.0` to `>=22.12.0`, and CI tests Node 22 and 24. Edge runtimes (Cloudflare Workers, Deno, Bun) are unaffected. The published type declarations now import shared types from the package's public entry points instead of hashed chunks.
