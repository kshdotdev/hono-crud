---
'hono-crud': patch
'@hono-crud/drizzle': patch
'@hono-crud/memory': patch
'@hono-crud/prisma': patch
---

`Model.timestamps` now stamps a new row's `createdAt` and `updatedAt` from one clock read, so the two are always the same instant. Each field used to get its own read, and a row created across a millisecond boundary came back with an `updatedAt` one millisecond after its `createdAt`.

- Core reads the clock once per insert and passes that instant, in epoch milliseconds, to the timestamp hook as a second argument: `managedTimestampValue(field, now)` on the endpoint classes, and the `timestampValue(field, now)` function `applyManagedInsertFields` / `applyManagedUpdateFields` accept. The Drizzle endpoints convert `now` to what each column stores (a `Date`, epoch ms, or an ISO string) instead of reading the clock per field, so a row whose `createdAt` is a `timestamp` column and whose `updatedAt` is a text column holds one instant in both.
- `batchCreate` reads the clock once per request on the memory, Drizzle and Prisma adapters: every row of one batch gets the same `createdAt` and `updatedAt`, as a multi-row `INSERT` with a `CURRENT_TIMESTAMP` default would give them. Rows of a batch used to be stamped one by one, so they shared a millisecond or not depending on timing. Batch upsert and import still stamp each inserted row on its own.
- For callers that stamp several rows as one write, `applyManagedInsertFields` takes the instant as an optional last argument (`now`), on the exported function and on the endpoint classes' protected method.

An override of `managedTimestampValue` that takes the field alone keeps compiling and working: each field gets what the override returns, as before. To get one instant, accept `now` and convert it instead of reading the clock. Updates and the Drizzle soft-delete marker are written as before.
