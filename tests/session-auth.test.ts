import { Hono } from 'hono';
import { createErrorHandler } from 'hono-crud';
import {
  type AuthEnv,
  createSessionAuthMiddleware,
  requireAuthenticated,
  requireRoles,
} from 'hono-crud/auth';
import { describe, expect, it, vi } from 'vitest';

/** better-auth's `getSession` result shape (admin plugin: comma-separated `role`). */
type BetterAuthLikeSession = {
  session: { id: string; userId: string };
  user: { id: string; email: string; role?: string | null };
};

const SESSIONS: Record<string, BetterAuthLikeSession> = {
  'token-admin': {
    session: { id: 's1', userId: 'u1' },
    user: { id: 'u1', email: 'ada@example.com', role: 'admin, user' },
  },
  'token-player': {
    session: { id: 's2', userId: 'u2' },
    user: { id: 'u2', email: 'bo@example.com', role: null },
  },
};

const getSession = vi.fn(async (c: { req: { header(name: string): string | undefined } }) => {
  const token = c.req.header('Authorization')?.replace(/^Bearer /, '');
  return token ? (SESSIONS[token] ?? null) : null;
});

const toUser = ({ user }: BetterAuthLikeSession) => ({
  id: user.id,
  email: user.email,
  roles: (user.role ?? 'user')
    .split(',')
    .map((role) => role.trim())
    .filter(Boolean),
});

function buildApp(requireAuth?: boolean) {
  const app = new Hono<AuthEnv>();
  app.onError(createErrorHandler());
  app.use(
    '*',
    createSessionAuthMiddleware<AuthEnv, BetterAuthLikeSession>({
      getSession,
      toUser,
      requireAuth,
      excludePaths: ['/health'],
    }),
  );
  app.get('/me', (c) =>
    c.json({ userId: c.var.userId ?? null, roles: c.var.roles ?? null, authType: c.var.authType }),
  );
  app.get('/admin', requireRoles('admin'), (c) => c.json({ ok: true }));
  app.get('/library', requireAuthenticated(), (c) => c.json({ ok: true }));
  app.get('/health', (c) => c.json({ authType: c.var.authType }));
  return app;
}

const as = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

describe('createSessionAuthMiddleware', () => {
  it('maps the session onto the auth context (userId, roles, authType session)', async () => {
    const res = await buildApp().request('/me', as('token-admin'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: 'u1',
      roles: ['admin', 'user'],
      authType: 'session',
    });
  });

  it('feeds role guards from the mapped roles', async () => {
    const app = buildApp();
    expect((await app.request('/admin', as('token-admin'))).status).toBe(200);
    const forbidden = await app.request('/admin', as('token-player'));
    expect(forbidden.status).toBe(403);
    expect(((await forbidden.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });

  it('rejects a request without a session with the 401 envelope by default', async () => {
    const res = await buildApp().request('/me');
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
    });
    expect((await buildApp().request('/me', as('unknown-token'))).status).toBe(401);
  });

  it('continues anonymously when requireAuth is false; guards decide per route', async () => {
    const app = buildApp(false);
    const me = await app.request('/me');
    expect(await me.json()).toEqual({ userId: null, roles: null, authType: 'none' });
    expect((await app.request('/library')).status).toBe(401);
    expect((await app.request('/library', as('token-player'))).status).toBe(200);
  });

  it('skips the lookup on excluded paths', async () => {
    getSession.mockClear();
    const res = await buildApp().request('/health');
    expect(await res.json()).toEqual({ authType: 'none' });
    expect(getSession).not.toHaveBeenCalled();
  });

  it('does not look the session up twice when middlewares are layered', async () => {
    getSession.mockClear();
    const app = new Hono<AuthEnv>();
    app.onError(createErrorHandler());
    app.use('*', createSessionAuthMiddleware({ getSession, toUser, requireAuth: false }));
    app.use('/library/*', createSessionAuthMiddleware({ getSession, toUser }));
    app.get('/library/items', (c) => c.json({ userId: c.var.userId }));
    const res = await app.request('/library/items', as('token-player'));
    expect(await res.json()).toEqual({ userId: 'u2' });
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it('propagates session-store failures instead of treating them as anonymous', async () => {
    const app = new Hono<AuthEnv>();
    app.onError(createErrorHandler());
    app.use(
      '*',
      createSessionAuthMiddleware({
        getSession: async () => {
          throw new Error('D1_ERROR: database unavailable');
        },
        toUser: () => ({ id: 'never' }),
        requireAuth: false,
      }),
    );
    app.get('/me', (c) => c.json({ ok: true }));
    expect((await app.request('/me')).status).toBe(500);
  });
});
