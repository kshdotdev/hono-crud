# Authentication

hono-crud provides JWT and API Key authentication middleware, plus composable authorization guards.

---

## JWT Middleware

The factory takes the secret in its config, so resolve it per request with
`env()` from `hono/adapter` — edge-safe on Cloudflare Workers, Deno, Bun, and
Node alike (never read `process.env` in edge-bound code):

<!-- docs-typecheck:prelude -->
```typescript
import { Hono } from 'hono';
import { env } from 'hono/adapter';
import { createJWTMiddleware } from 'hono-crud/auth';
import type { AuthEnv } from 'hono-crud/auth';

const app = new Hono<AuthEnv>();

app.use('/api/*', async (c, next) => {
  const { JWT_SECRET } = env<{ JWT_SECRET: string }>(c);
  return createJWTMiddleware({
    secret: JWT_SECRET,
    algorithm: 'HS256',        // default
    issuer: 'my-app',          // optional: validate iss claim
    audience: 'my-api',        // optional: validate aud claim
    clockToleranceSeconds: 30, // optional: seconds of clock skew tolerance
  })(c, next);
});

// After middleware runs, context variables are available:
app.get('/api/me', (c) => {
  return c.json({
    userId: c.var.userId,
    user: c.var.user,        // { id, email, roles, permissions, metadata }
    roles: c.var.roles,      // string[]
    authType: c.var.authType // 'jwt'
  });
});
```

### Custom Token Extraction

```typescript
app.use('/api/*', async (c, next) => {
  const { JWT_SECRET } = env<{ JWT_SECRET: string }>(c);
  return createJWTMiddleware({
    secret: JWT_SECRET,
    extractToken: (ctx) => {
      // Extract from a custom header instead of Authorization
      return ctx.req.header('X-Auth-Token') ?? null;
    },
    extractUser: (claims) => ({
      id: String(claims.sub),
      email: claims.email,
      roles: (claims.realm_access as { roles?: string[] } | undefined)?.roles,
      permissions: typeof claims.scope === 'string' ? claims.scope.split(' ') : undefined,
    }),
  })(c, next);
});
```

Common identity claims (`email`, `roles`, `permissions`, `metadata`) are
already typed on `JWTClaims`; custom claims (like Keycloak's `realm_access`
or OAuth's `scope` above) pass through as `unknown`, so narrow them with a
`typeof` check or a targeted cast before use.

### Manual Token Verification

```typescript
import { verifyJWT, decodeJWT } from 'hono-crud/auth';

declare const token: string;      // e.g. from the Authorization header
declare const JWT_SECRET: string; // resolve via env(c) inside a handler

// Verify and decode
const claims = await verifyJWT(token, { secret: JWT_SECRET });

// Decode without verification (for debugging)
const decoded = decodeJWT(token); // { header, payload } | null
```

---

## API Key Middleware

```typescript
import {
  createAPIKeyMiddleware,
  MemoryAPIKeyStorage,
  generateAPIKey,
  hashAPIKey,
} from 'hono-crud/auth';
import { createStorageMiddleware } from 'hono-crud/storage';

// Setup storage (recommended: per-request injection, edge-safe)
const apiKeyStorage = new MemoryAPIKeyStorage();
app.use('*', createStorageMiddleware({ apiKeyStorage }));

// Generate and store an API key
const key = generateAPIKey();
await apiKeyStorage.store({
  id: crypto.randomUUID(),
  keyHash: await hashAPIKey(key),
  name: 'My API Key',
  userId: 'user-123',
  roles: ['admin'],
  permissions: ['users:read', 'users:write'],
  active: true,
  createdAt: new Date(),
  expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
});

// Apply middleware
app.use('/api/*', createAPIKeyMiddleware({
  headerName: 'X-API-Key',     // default
  // Or: queryParam: 'api_key'
}));
```

### Resolving the key store

`createAPIKeyMiddleware` resolves which backend to look keys up against in this
order:

1. **`lookupKey`** — a convenience function `(keyHash) => APIKeyLookupResult`.
   It is optional and takes priority when provided. Use it when you only need a
   bare lookup without a full storage backend.
2. **`storage`** — an `APIKeyStorage` instance passed directly on the config.
   The middleware calls `storage.lookup()` and fires `storage.updateLastUsed()`.
3. **Configured context / global `apiKeyStorage`** — injected with
   `createStorageMiddleware({ apiKeyStorage })` (as above, recommended) or set
   once via `setAPIKeyStorage()` on a long-lived server (context takes priority
   over the global).

If none of these resolve, the middleware throws a `ConfigurationException`.

```typescript
import { createAPIKeyMiddleware, MemoryAPIKeyStorage } from 'hono-crud/auth';
import type { APIKeyEntry } from 'hono-crud/auth';

const apiKeyStorage = new MemoryAPIKeyStorage();
declare const myKeyTable: Map<string, APIKeyEntry>; // your own key table

// Pass storage explicitly on the config instead of relying on a global
app.use('/api/*', createAPIKeyMiddleware({
  headerName: 'X-API-Key',
  storage: apiKeyStorage,
}));

// Or the lightweight lookupKey overload (no full storage backend)
app.use('/api/*', createAPIKeyMiddleware({
  lookupKey: async (keyHash) => myKeyTable.get(keyHash) ?? null,
}));
```

---

## Combined Auth

Support both JWT and API Key on the same routes:

```typescript
import { createAuthMiddleware, optionalAuth } from 'hono-crud/auth';

// Require one of JWT or API Key
app.use('/api/*', async (c, next) => {
  const { JWT_SECRET } = env<{ JWT_SECRET: string }>(c);
  return createAuthMiddleware({
    jwt: {
      secret: JWT_SECRET,
      issuer: 'my-app',
    },
    apiKey: {
      headerName: 'X-API-Key',
    },
  })(c, next);
});

// Optional auth: sets user if present, allows anonymous
app.use('/public/*', async (c, next) => {
  const { JWT_SECRET } = env<{ JWT_SECRET: string }>(c);
  return optionalAuth({
    jwt: { secret: JWT_SECRET },
  })(c, next);
});
```

---

## Guards

Guards are Hono middleware that check authorization after authentication.

### Role Guards

```typescript
import { requireRoles, requireAllRoles, requireAuthenticated } from 'hono-crud/auth';

// Require at least one of the specified roles (OR)
app.use('/admin/*', requireRoles('admin', 'super-admin'));

// Require ALL of the specified roles (AND)
app.use('/super/*', requireAllRoles('admin', 'verified'));

// Require any authenticated user (no role check)
app.use('/api/*', requireAuthenticated());
```

### Permission Guards

```typescript
import { requirePermissions, requireAnyPermission } from 'hono-crud/auth';

// Require ALL permissions
app.use('/users/*', requirePermissions('users:read', 'users:write'));

// Require at least one permission
app.use('/data/*', requireAnyPermission('data:read', 'data:admin'));
```

### Custom Guards

```typescript
import { requireAuth, requireOwnership, requireOwnershipOrRole } from 'hono-crud/auth';

// Stand-in for your database client
declare const db: {
  posts: { findFirst(args: { where: { id: string } }): Promise<{ authorId: string } | null> };
};

// Custom authorization check
app.use('/premium/*', requireAuth((user) => {
  return user.metadata?.subscription === 'premium';
}));

// Ownership check
app.use('/users/:id/*', requireOwnership((ctx) => ctx.req.param('id')));

// Owner OR admin
app.use('/posts/:id/*', requireOwnershipOrRole(
  async (ctx) => {
    const id = ctx.req.param('id');
    if (!id) return undefined; // undefined never matches: access is denied
    const post = await db.posts.findFirst({ where: { id } });
    return post?.authorId;
  },
  'admin'
));
```

### Guard Composition

```typescript
import {
  allOf,
  anyOf,
  denyAll,
  allowAll,
  requireRoles,
  requirePermissions,
  requireAuth,
  requireOwnership,
} from 'hono-crud/auth';
import type { Context } from 'hono';

// Stand-in: resolves the owner of the requested resource
declare function getResourceOwnerId(ctx: Context<AuthEnv>): string;

// ALL guards must pass (AND)
app.use('/secure/*', allOf(
  requireRoles('admin'),
  requirePermissions('secure:access'),
  requireAuth((user) => user.metadata?.mfaEnabled === true)
));

// ANY guard must pass (OR)
app.use('/shared/*', anyOf(
  requireRoles('admin'),
  requireOwnership((ctx) => getResourceOwnerId(ctx)),
  requirePermissions('shared:access')
));

// Block a route entirely
app.use('/maintenance/*', denyAll('Service temporarily unavailable'));

// Explicitly mark as public
app.use('/public/*', allowAll());
```

### Guards with registerCrud

```typescript
import { fromHono, registerCrud } from 'hono-crud';
import type { EndpointClass } from 'hono-crud';
import { requireAuthenticated, requireRoles } from 'hono-crud/auth';

// Your CRUD endpoint classes (see the getting-started guide)
declare const UserCreate: EndpointClass<AuthEnv>;
declare const UserList: EndpointClass<AuthEnv>;
declare const UserRead: EndpointClass<AuthEnv>;
declare const UserUpdate: EndpointClass<AuthEnv>;
declare const UserDelete: EndpointClass<AuthEnv>;

const api = fromHono(new Hono<AuthEnv>());

registerCrud(api, '/users', {
  create: UserCreate,
  list: UserList,
  read: UserRead,
  update: UserUpdate,
  delete: UserDelete,
}, {
  // Applied to all endpoints
  middlewares: [requireAuthenticated()],
  // Applied to specific endpoints
  endpointMiddlewares: {
    create: [requireRoles('admin')],
    delete: [requireRoles('admin')],
  },
});
```

---

## Sessions from an external auth library

`createSessionAuthMiddleware` authenticates requests with a session your auth
library resolves (better-auth, Lucia, Auth.js, your own table). It calls
`setAuthContext(c, user, 'session')`, so `userId`, `user`, `roles`,
`permissions` and `authType` are set and every guard, audit `userId`, owner
scope and policy works. It has no dependency on any auth library.

- `getSession(c)` returns the session or `null`. It runs per request, so it
  can build a request-scoped auth instance from `c.env` (a D1 binding on
  Workers). Errors it throws propagate as a 500; a broken session store never
  turns into an anonymous request.
- `toUser(session, c)` maps the session to `{ id, email?, roles?, permissions? }`.
- `requireAuth` (default `true`) answers 401 without a session. Set it to
  `false` to let anonymous requests through with `authType: 'none'` and decide
  per route with `requireAuthenticated()` / `requireRoles()`.
- `excludePaths` skips the lookup. A request that an earlier middleware
  already authenticated is passed through without a second lookup, so an
  optional instance on `*` and a required one on a sub-tree compose.

### better-auth

[better-auth](https://www.better-auth.com) handles sign-up, sign-in, OAuth,
2FA and sessions; hono-crud handles CRUD and authorization. better-auth's user
has no `roles` array: the admin plugin stores `role` as a comma-separated
string, so map it in `toUser` (guards read `user.roles`).

```typescript
import { createSessionAuthMiddleware, requireAuthenticated, requireRoles } from 'hono-crud/auth';

// Shape of better-auth's `auth.api.getSession()` result (the admin plugin adds `role`).
type BetterAuthSession = {
  session: { id: string; userId: string; expiresAt: Date };
  user: { id: string; email: string; role?: string | null };
};

// Your better-auth factory. On Workers, build it per request from the D1
// binding: `betterAuth({ database: drizzleAdapter(drizzle(env.DB), { provider: 'sqlite' }), ... })`.
declare function createAuth(env: unknown): {
  handler(request: Request): Promise<Response>;
  api: { getSession(input: { headers: Headers }): Promise<BetterAuthSession | null> };
};

// better-auth's own routes (sign-in, sign-up, callbacks, ...)
app.on(['POST', 'GET'], '/api/auth/*', (c) => createAuth(c.env).handler(c.req.raw));

// Every other API route: resolve the session, continue anonymously without one.
app.use(
  '/api/*',
  createSessionAuthMiddleware<AuthEnv, BetterAuthSession>({
    getSession: (c) => createAuth(c.env).api.getSession({ headers: c.req.raw.headers }),
    toUser: ({ user }) => ({
      id: user.id,
      email: user.email,
      roles: (user.role ?? 'user')
        .split(',')
        .map((role) => role.trim())
        .filter(Boolean),
    }),
    requireAuth: false,
    excludePaths: ['/api/auth/*'],
  }),
);

app.get('/api/library', requireAuthenticated(), (c) => c.json({ userId: c.var.userId }));
app.delete('/api/users/:id', requireRoles('admin'), (c) => c.json({ deleted: c.req.param('id') }));
```

With `registerCrud`, pass the guards as `middlewares` / `endpointMiddlewares`
(see [Guards with registerCrud](#guards-with-registercrud)).

### Architecture

```
Request -> CORS -> Session Middleware -> Auth Guards -> CRUD Endpoint
                        |
                   better-auth
                 (validates session)
```
