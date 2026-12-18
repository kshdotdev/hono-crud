---
'hono-crud': patch
---

A `fromHono` app now mounts and chains wherever a plain `OpenAPIHono` does. `fromHono(app)` sets up `app` itself and returns it, where it used to return a `Proxy` around it, and Hono and `@hono/zod-openapi` keep state in private fields that a `Proxy` doesn't have.

- A plain `OpenAPIHono` can mount a `fromHono` app: `new OpenAPIHono().route('/api', fromHono(...))` threw `TypeError: Cannot read private member #parentApp`. The parent no longer has to be a `fromHono` app.
- The app `basePath()` returns is a `fromHono` app. `.get(path, Endpoint)` on it registers the class route under the base path, and `registerCrud(...)` no longer throws "the app was not created by fromHono()". The new app keeps the options of the one it came from, and has its own operationIds and OpenAPI document.
- `onError()`, `notFound()` and the other methods that return the app now return the `fromHono` app, so at runtime a class route can follow them in a chain.
- `buildPerTenantOpenApi()` lists the paths of an app with a base path under that base path (`/v1/comments`), as the live document does. It listed them without it (`/comments`).

The types don't show the second and third points. `HonoOpenAPIApp` is unchanged, so `basePath()`, `onError()` and `notFound()` are still typed as returning a plain `OpenAPIHono`, and `app.basePath('/v1').get('/ping', Ping)` is a type error. Pass the result through `fromHono`, which returns the same app typed for class routes: `fromHono(app.basePath('/v1')).get('/ping', Ping)`.

**Breaking (small):** `fromHono(app)` now modifies `app`. The `OpenAPIHono` you pass in and the app you get back are the same object. Code that keeps using the instance it passed in, calls `fromHono` on one app in more than one place, or mounts a `fromHono` app on a plain `Hono` sees these changes:

- `get`/`post`/`put`/`patch`/`delete`/`options`/`head` on the instance you passed in now register an endpoint class given as their last argument. Plain handlers work as before.
- `doc` on that instance is the `fromHono` one, which defaults `openapi` to `3.1.0`. It still takes `@hono/zod-openapi`'s own arguments (a config function, generator options), and now keeps config fields such as `tags` instead of dropping them. `basePath` on that instance is replaced as well.
- A second `fromHono(app, options)` returns the same app, with one set of routes and one operationId check, where it used to build an independent wrapper with options of its own. Its options now apply on top of the shared app's, for everyone holding that app. An option passed as `undefined` keeps its current value. `operationIds` can only change while the app has no class routes; after that, a different value throws.
- A `fromHono` app mounted on a plain `Hono` now leaves its errors to the parent's `onError()`, as any Hono sub-app without an `onError()` of its own does. It used to answer them with Hono's default handler (an `HTTPException`'s own response, otherwise a plain-text 500), and the parent's `onError()` never saw them.
