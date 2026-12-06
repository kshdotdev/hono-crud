---
'hono-crud': patch
'@hono-crud/memory': patch
'@hono-crud/drizzle': patch
'@hono-crud/prisma': patch
---

Cursor pagination now walks both ways. Cursor-mode list responses carry `result_info.prev_cursor` next to `next_cursor`; either one goes back as `?cursor=`, and both pages come back in ascending order. `prev_cursor` is present only while rows precede the page, so the first page looks exactly as before.

- The keyset key is the cursor field plus the primary key (the same tie-break sorted reads use since #144), so a non-unique cursor field such as `createdAt` walks every row exactly once in both directions. Before, rows sharing a cursor value at a page boundary were skipped.
- Compatible with existing callers: when the cursor field is the only primary key (the default `id`), `next_cursor` keeps its old format (`encodeCursor(id)`), and cursors minted by earlier releases are still accepted. Other cursors are URL-safe `c2.` tokens that also carry Date values (timestamp cursor fields on D1).
- Prisma now uses the same WHERE keyset window as Drizzle and memory instead of its native `cursor` option, so a cursor whose boundary row was deleted continues the walk instead of returning an empty page.
- The typed RPC client sees `prev_cursor` on `ResultInfo` and `limit` on `CrudListQuery`; the OpenAPI list schema documents `prev_cursor`.
- `hono-crud/internal` exports the shared keyset helpers (`resolveCursorWindow`, `encodeKeysetCursor`, `decodeKeysetCursor`, `isPastCursor`, `cursorKeyFields`) for adapter authors.
