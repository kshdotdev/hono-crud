---
'hono-crud': patch
---

The component `$ref` for documented includes applies to a model's static `schema` only. A row schema returned by `Model.resolveSchema` keeps the inline shape: it can be a new object on every request, and referencing it would register one more schema per request in `@asteasolutions/zod-to-openapi`'s registry, which never releases them.
