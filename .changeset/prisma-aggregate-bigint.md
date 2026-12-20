---
'@hono-crud/prisma': patch
---

Fix aggregate requests over BigInt columns on the Prisma adapter. Prisma returns a JS `bigint` for a BigInt column, as a group key and from `_sum` / `_min` / `_max`, and `PrismaAggregateEndpoint` copied it into the response, which JSON cannot carry: `GET /orders/aggregate?count=*&groupBy=<BigInt column>` and `?sum=<BigInt column>` answered 500. A BigInt group key is now a string (`{ "customerId": "42" }`), exact at any size and the form every group key has on the memory and drizzle adapters. `sum`, `min` and `max` over a BigInt column are numbers, as the response schema declares: exact up to `Number.MAX_SAFE_INTEGER` and rounded to the nearest double beyond it, so a value's type never depends on its size.

Behaviour change for `count=<field>` requests: 0.1.23 answered one from rows when its result held a BigInt, to keep the bigint out of the response. The database now computes it like any other request. In such a request (`?count=age&max=<BigInt column>`), `min` and `max` over a BigInt column go from `null` to the database's value, and `sum` goes from `0` to the real sum, because the rows path sums and compares JS numbers only. Its group key stays a string.
