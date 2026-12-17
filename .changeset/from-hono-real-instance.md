---
'hono-crud': patch
---

A `fromHono` app now mounts and chains wherever a plain `OpenAPIHono` does. `fromHono(app)` sets up `app` itself and returns it, where it used to return a `Proxy` around it, and Hono and `@hono/zod-openapi` keep state in private fields that a `Proxy` doesn't have.

- A plain `OpenAPIHono` can mount a `fromHono` app: `new OpenAPIHono().route('/api', fromHono(...))` threw `TypeError: Cannot read private member #parentApp`. The parent no longer has to be a `fromHono` app.
- `basePath()` returns a `fromHono` app. `.get(path, Endpoint)` on it registers the class route under the base path, and `registerCrud(...)` no longer throws "the app was not created by fromHono()". The new app keeps the options of the one it came from, and has its own operationIds and OpenAPI document.
- `onError()`, `notFound()` and the other methods that return the app now return the `fromHono` app, so a class route can follow them in a chain.

`fromHono(app)` now modifies `app`: the `OpenAPIHono` you pass in and the app you get back are the same object, so `get`/`post`/`put`/`patch`/`delete`/`options`/`head`, `doc` and `basePath` are replaced on your instance too. At runtime `doc` still takes `@hono/zod-openapi`'s own arguments (a config function, generator options), and now keeps config fields such as `tags` instead of dropping them.

Calling `fromHono` twice on the same app returns that app both times, with one set of routes and one operationId check, where it used to build two independent wrappers. Options passed on a later call apply on top of the current ones. `operationIds` can only change while the app has no class routes; after that, a different value throws.
