/**
 * FTS5 full-text search on a real Cloudflare D1 binding: the same scenario as
 * tests/drizzle-fts5.test.ts (bm25 ranking, prefix matching, diacritics,
 * escaping, snippets, trigger sync, soft-delete, filters), with the migration
 * statements from `defineFts5Index().migration()` applied one by one through
 * `D1Database.prepare().run()` — the way a D1 migration runs them.
 */
import { env } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/d1';
import { describe } from 'vitest';
import { registerFts5Cases } from '../fts5-cases';

describe('FTS5 search on Cloudflare D1', () => {
  registerFts5Cases({
    exec: async (statement) => {
      await env.DB.prepare(statement).run();
    },
    injectDb: (app) => {
      app.use('*', async (c, next) => {
        c.set('db' as never, drizzle(env.DB) as never);
        await next();
      });
    },
    request: async (app, path, init) =>
      app.fetch(new Request(`https://example.com${path}`, init), { DB: env.DB }),
  });
});
