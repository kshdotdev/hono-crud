/**
 * Bidirectional keyset cursor pagination on a real Cloudflare D1 binding.
 *
 * The cursor field is a NON-UNIQUE `integer({ mode: 'timestamp_ms' })`
 * column, so the walk exercises the two things better-sqlite3 tests cannot
 * prove on D1: Date boundary values round-tripping through the cursor token
 * (D1 binds only primitives — Drizzle maps the Date back to epoch ms) and the
 * primary-key tie-break over rows that share a timestamp.
 */
import { env } from 'cloudflare:test';
import { DrizzleListEndpoint } from '@hono-crud/drizzle';
import { OpenAPIHono } from '@hono/zod-openapi';
import { drizzle } from 'drizzle-orm/d1';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import {
  decodeCursor,
  defineMeta,
  defineModel,
  encodeCursor,
  fromHono,
  registerCrud,
} from 'hono-crud';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

type Env = { Bindings: { DB: D1Database } };

const gamesTable = sqliteTable('cursor_games', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  publishedAt: integer('published_at', { mode: 'timestamp_ms' }).notNull(),
});

const gameMeta = defineMeta({
  model: defineModel({
    tableName: 'cursor_games',
    schema: z.object({ id: z.string(), title: z.string(), publishedAt: z.coerce.date() }),
    primaryKeys: ['id'],
    table: gamesTable,
  }),
});

class GamesByPublishedAt extends DrizzleListEndpoint<Env, typeof gameMeta> {
  _meta = gameMeta;
  protected override cursorPaginationEnabled = true;
  protected override cursorField = 'publishedAt';
}

class GamesById extends DrizzleListEndpoint<Env, typeof gameMeta> {
  _meta = gameMeta;
  protected override cursorPaginationEnabled = true;
}

function buildApp() {
  const base = new OpenAPIHono<Env>();
  base.use('*', async (c, next) => {
    c.set('db' as never, drizzle(c.env.DB) as never);
    await next();
  });
  const app = fromHono(base);
  registerCrud(app, '/games', { list: GamesByPublishedAt });
  registerCrud(app, '/games-by-id', { list: GamesById });
  return app;
}

type Page = {
  result: Array<{ id: string; publishedAt: string }>;
  result_info: {
    has_next_page: boolean;
    has_prev_page: boolean;
    next_cursor?: string;
    prev_cursor?: string;
  };
};

const T0 = Date.parse('2026-01-01T00:00:00Z');
// 8 rows over 3 distinct timestamps → heavy ties on the cursor field.
const ROWS = [
  { id: 'g-08', at: T0 },
  { id: 'g-03', at: T0 },
  { id: 'g-05', at: T0 + 1000 },
  { id: 'g-01', at: T0 + 1000 },
  { id: 'g-07', at: T0 + 1000 },
  { id: 'g-02', at: T0 + 2000 },
  { id: 'g-06', at: T0 + 2000 },
  { id: 'g-04', at: T0 + 2000 },
];
const EXPECTED = [...ROWS]
  .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
  .map((row) => row.id);

describe('bidirectional cursor pagination on Cloudflare D1', () => {
  const app = buildApp();
  const get = async (path: string): Promise<Page> => {
    const res = await app.fetch(new Request(`https://example.com${path}`), { DB: env.DB });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as Page;
  };
  const next = (base: string, cursor: string) =>
    get(`${base}?limit=3&cursor=${encodeURIComponent(cursor)}`);

  beforeEach(async () => {
    await env.DB.prepare('DROP TABLE IF EXISTS cursor_games').run();
    await env.DB.prepare(
      'CREATE TABLE cursor_games (id TEXT PRIMARY KEY, title TEXT NOT NULL, published_at INTEGER NOT NULL)',
    ).run();
    await env.DB.batch(
      ROWS.map((row) =>
        env.DB.prepare('INSERT INTO cursor_games (id, title, published_at) VALUES (?, ?, ?)').bind(
          row.id,
          `Game ${row.id}`,
          row.at,
        ),
      ),
    );
  });

  it('walks a tied timestamp cursor forward and back, every row exactly once', async () => {
    const forward: string[][] = [];
    let page = await get('/games?limit=3');
    forward.push(page.result.map((row) => row.id));
    while (page.result_info.next_cursor) {
      page = await next('/games', page.result_info.next_cursor);
      forward.push(page.result.map((row) => row.id));
    }
    expect(forward.flat()).toEqual(EXPECTED);
    expect(forward.map((ids) => ids.length)).toEqual([3, 3, 2]);
    expect(page.result_info.has_next_page).toBe(false);
    expect(page.result_info.has_prev_page).toBe(true);

    const backward: string[][] = [];
    while (page.result_info.prev_cursor) {
      page = await next('/games', page.result_info.prev_cursor);
      backward.unshift(page.result.map((row) => row.id));
    }
    expect(backward).toEqual(forward.slice(0, -1));
    expect(page.result_info.has_prev_page).toBe(false);
    expect(page.result_info.has_next_page).toBe(true);
  });

  it('keeps the legacy next_cursor format when the cursor field is the primary key', async () => {
    const page1 = await get('/games-by-id?limit=3');
    expect(page1.result.map((row) => row.id)).toEqual(['g-01', 'g-02', 'g-03']);
    expect(decodeCursor(page1.result_info.next_cursor as string)).toBe('g-03');

    // A cursor minted by an earlier release keeps working.
    const page2 = await next('/games-by-id', encodeCursor('g-03'));
    expect(page2.result.map((row) => row.id)).toEqual(['g-04', 'g-05', 'g-06']);

    const back = await next('/games-by-id', page2.result_info.prev_cursor as string);
    expect(back.result.map((row) => row.id)).toEqual(['g-01', 'g-02', 'g-03']);
  });
});
