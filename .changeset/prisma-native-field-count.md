---
'@hono-crud/prisma': patch
---

The Prisma adapter counts aggregate `?count=<field>` in the database instead of reading every matching row into memory. `PrismaAggregateEndpoint` passes `_count: { _all: true, <field>: true }` to Prisma's `aggregate` / `groupBy` and reports each field's non-null count as `count<Field>`, so `GET /users/aggregate?count=id&avg=age&groupBy=role` is a single `groupBy` query. The response carries only the requested aliases: the row `count` appears only when `count=*` is also requested. Because the database does the grouping, group keys of such a request keep their column type (`{ "age": 30 }`, not `{ "age": "30" }`), and `sum` / `avg` / `min` / `max` in the same request are the database's values, as for any other natively computed aggregate (an `avg` over no values is `0`, not `null`). `countDistinct` and `having` are still computed in memory.
