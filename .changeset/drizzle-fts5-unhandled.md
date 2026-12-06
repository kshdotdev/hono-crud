---
'@hono-crud/drizzle': patch
---

An FTS5 search misconfiguration (non-SQLite dialect, searchable field outside the index) still answers 500 `CONFIGURATION_ERROR`, and Cloudflare Workers no longer also logs it as an unhandled promise rejection.
