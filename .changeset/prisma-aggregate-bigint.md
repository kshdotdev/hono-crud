---
'@hono-crud/prisma': patch
---

Fix aggregate requests over BigInt columns on the Prisma adapter. Prisma returns a JS `bigint` for a BigInt column, as a group key and from `_sum` / `_min` / `_max`, and `PrismaAggregateEndpoint` copied it into the response, which JSON cannot carry: `GET /orders/aggregate?count=*&groupBy=<BigInt column>` and `?sum=<BigInt column>` answered 500. A BigInt group key is now a string (`{ "customerId": "42" }`), exact at any size and the form every group key has on the memory and drizzle adapters. `sum`, `min` and `max` over a BigInt column are numbers, as the response schema declares: exact up to `Number.MAX_SAFE_INTEGER` and rounded to the nearest double beyond it, so a value's type never depends on its size.

A `count=<field>` request whose result holds a BigInt is no longer answered from rows, as 0.1.23 did to keep the bigint out of the response: the database computes it like any other request. Its group keys are the same strings as before. Its `sum` / `min` / `max` over a BigInt column are now the database's values, where the rows gave `0` / `null`.
