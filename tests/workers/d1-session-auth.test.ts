/**
 * Session auth on Workers: `getSession` resolves the session per request from
 * the D1 binding on `c.env` (the shape of a request-scoped better-auth
 * instance over D1), and the mapped user drives hono-crud's guards.
 */
import { env } from 'cloudflare:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { createErrorHandler } from 'hono-crud';
import { type AuthEnv, createSessionAuthMiddleware, requireRoles } from 'hono-crud/auth';
import { beforeEach, describe, expect, it } from 'vitest';

type Env = AuthEnv & { Bindings: { DB: D1Database } };
type SessionRow = { user_id: string; role: string | null };

function buildApp() {
  const app = new OpenAPIHono<Env>();
  app.onError(createErrorHandler());
  app.use(
    '/api/*',
    createSessionAuthMiddleware<Env, SessionRow>({
      getSession: (c) => {
        const token = c.req.header('Authorization')?.replace(/^Bearer /, '');
        if (!token) return null;
        return c.env.DB.prepare(
          'SELECT user_id, role FROM auth_sessions WHERE token = ? AND expires_at > ?',
        )
          .bind(token, Date.now())
          .first<SessionRow>();
      },
      toUser: (row) => ({
        id: row.user_id,
        roles: (row.role ?? 'user').split(',').filter(Boolean),
      }),
    }),
  );
  app.get('/api/me', (c) => c.json({ userId: c.var.userId, authType: c.var.authType }));
  app.get('/api/admin', requireRoles('admin'), (c) => c.json({ ok: true }));
  return app;
}

describe('createSessionAuthMiddleware on Cloudflare Workers + D1', () => {
  const app = buildApp();
  const get = (path: string, token?: string) =>
    app.fetch(
      new Request(`https://example.com${path}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }),
      { DB: env.DB },
    );

  beforeEach(async () => {
    await env.DB.prepare('DROP TABLE IF EXISTS auth_sessions').run();
    await env.DB.prepare(
      'CREATE TABLE auth_sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, role TEXT, expires_at INTEGER NOT NULL)',
    ).run();
    const later = Date.now() + 60_000;
    await env.DB.batch([
      env.DB.prepare('INSERT INTO auth_sessions VALUES (?, ?, ?, ?)').bind(
        't-admin',
        'u1',
        'admin',
        later,
      ),
      env.DB.prepare('INSERT INTO auth_sessions VALUES (?, ?, ?, ?)').bind(
        't-player',
        'u2',
        null,
        later,
      ),
      env.DB.prepare('INSERT INTO auth_sessions VALUES (?, ?, ?, ?)').bind('t-old', 'u3', null, 1),
    ]);
  });

  it('authenticates from a D1-backed session per request', async () => {
    const res = await get('/api/me', 't-player');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: 'u2', authType: 'session' });
  });

  it('answers 401 without a valid session and 403 without the role', async () => {
    expect((await get('/api/me')).status).toBe(401);
    expect((await get('/api/me', 't-old')).status).toBe(401);
    expect((await get('/api/admin', 't-player')).status).toBe(403);
    expect((await get('/api/admin', 't-admin')).status).toBe(200);
  });
});
