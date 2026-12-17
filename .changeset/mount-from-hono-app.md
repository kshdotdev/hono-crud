---
'hono-crud': patch
---

`app.route(path, sub)` on a `fromHono` app now mounts a `fromHono` sub-app. `@hono/zod-openapi` 1.6 writes a private field on the app it mounts, which threw `TypeError: Cannot read private member #parentApp` when that app was the `fromHono` proxy. The parent now mounts the app behind the proxy and returns itself, so a chained `.get(path, Endpoint)` still registers a class route. A plain `OpenAPIHono` parent still can't mount a `fromHono` app: create the parent with `fromHono` too.
