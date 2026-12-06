---
'hono-crud': patch
---

`hono-crud/auth` adds `createSessionAuthMiddleware({ getSession, toUser, requireAuth?, excludePaths?, errorMessage? })`. It authenticates requests with a session resolved by an external auth library (better-auth, Lucia, Auth.js, your own table) and maps it onto the auth context with `setAuthContext(c, user, 'session')`, so guards, audit `userId`, owner scope and policies work.

- It has no dependency on any auth library. `getSession(c)` runs per request, so it can build a request-scoped auth instance from `c.env` (for example better-auth over a D1 binding).
- `requireAuth: false` lets anonymous requests through with `authType: 'none'`, and guards decide per route. A request that is already authenticated skips the lookup, so optional and required instances can be layered.
- Errors thrown by `getSession` propagate as a 500; they never turn into an anonymous request.

The better-auth example in `docs/authentication.md` used to set `c.var.user` to the raw better-auth user without calling `setAuthContext`. Its `requireRoles('admin')` therefore always answered 403 (better-auth stores `role`, guards read `roles`) and `userId` was never set. The example now uses the new middleware, maps the admin plugin's comma-separated `role` to `roles`, and is typechecked.
