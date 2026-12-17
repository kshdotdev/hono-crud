---
'hono-crud': patch
---

Give every `registerCrud` route a default OpenAPI `operationId` (#151).

Ids are `<verb><Resource>`, derived from the endpoint slot and the registered path: `/comments` gets `listComments`, `createComment`, `getComment`, `updateComment` and `deleteComment`, and `/notes/:noteId/comments` gets `listNoteComments`. Client generators use these as function names instead of building them from method and path (`getApiNotesByIdComments`). An explicit `schema.operationId` still wins, and a generated id that duplicates another class route or `registerCrud` route in the same app fails at setup (routes added with `app.openapi()` aren't checked). A path segment with no ASCII letter or digit (`/商品`) is named from the model's `tableName`.

**Upgrading:** if you generate a client from the spec today, its function names change on regeneration. Pass `fromHono(app, { operationIds: false })` to emit no default ids and keep the previous function names. The duplicate check and `operationIds: false` apply per `fromHono(...)` instance, so an app composed of sub-apps passes the option to each `fromHono` call.
