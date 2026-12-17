/**
 * FTS5 full-text search on SQLite (libsql): the shared scenario plus the
 * definition-time contract of `defineFts5Index` and the query compiler.
 * The same scenario runs on real D1 in tests/workers/d1-fts5.test.ts.
 */
import {
  DrizzleSearchEndpoint,
  buildFts5Match,
  defineFts5Index,
  tokenizeFts5Query,
} from '@hono-crud/drizzle';
import { createClient } from '@libsql/client';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { defineMeta, defineModel, fromHono, registerCrud } from 'hono-crud';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { gamesTable, registerFts5Cases } from './fts5-cases';

const client = createClient({ url: ':memory:' });
const db = drizzle(client);

describe('FTS5 search on SQLite (libsql)', () => {
  registerFts5Cases({
    exec: async (statement) => {
      await db.run(sql.raw(statement));
    },
    injectDb: (app) => {
      app.use('*', async (c, next) => {
        c.set('db' as never, db as never);
        await next();
      });
    },
    request: async (app, path, init) => app.request(path, init),
  });
});

describe('defineFts5Index', () => {
  it('emits the external-content table, sync triggers and a rebuild', () => {
    const index = defineFts5Index({ table: gamesTable, columns: ['title', 'description'] });
    expect(index.name).toBe('fts_games_fts');
    expect(index.columnNames).toEqual(['title', 'description']);
    expect(index.migration()).toEqual([
      `CREATE VIRTUAL TABLE IF NOT EXISTS "fts_games_fts" USING fts5("title", "description", content='fts_games', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2', prefix='2 3')`,
      `CREATE TRIGGER IF NOT EXISTS "fts_games_fts_ai" AFTER INSERT ON "fts_games" BEGIN INSERT INTO "fts_games_fts"(rowid, "title", "description") VALUES (new.rowid, new."title", new."description"); END`,
      `CREATE TRIGGER IF NOT EXISTS "fts_games_fts_ad" AFTER DELETE ON "fts_games" BEGIN INSERT INTO "fts_games_fts"("fts_games_fts", rowid, "title", "description") VALUES('delete', old.rowid, old."title", old."description"); END`,
      `CREATE TRIGGER IF NOT EXISTS "fts_games_fts_au" AFTER UPDATE OF "title", "description" ON "fts_games" BEGIN INSERT INTO "fts_games_fts"("fts_games_fts", rowid, "title", "description") VALUES('delete', old.rowid, old."title", old."description"); INSERT INTO "fts_games_fts"(rowid, "title", "description") VALUES (new.rowid, new."title", new."description"); END`,
      `INSERT INTO "fts_games_fts"("fts_games_fts") VALUES('rebuild')`,
    ]);
    expect(index.dropMigration()).toHaveLength(4);
  });

  it('maps model fields to database column names and honours options', () => {
    const posts = sqliteTable('posts', {
      seq: integer('seq').primaryKey(),
      titlePt: text('title_pt'),
    });
    const index = defineFts5Index({
      table: posts,
      columns: ['titlePt'],
      name: 'posts_search',
      contentRowid: 'seq',
      tokenize: 'porter unicode61',
      prefixIndex: [],
    });
    const [create, insertTrigger, , updateTrigger] = index.migration();
    expect(create).toBe(
      `CREATE VIRTUAL TABLE IF NOT EXISTS "posts_search" USING fts5("title_pt", content='posts', content_rowid='seq', tokenize='porter unicode61')`,
    );
    expect(insertTrigger).toContain('VALUES (new."seq", new."title_pt")');
    expect(updateTrigger).toContain('AFTER UPDATE OF "title_pt", "seq" ON "posts"');
  });

  it('follows the database casing for columns without explicit names', () => {
    const catalog = sqliteTable('catalog', {
      id: text().primaryKey(),
      titlePt: text().notNull(),
      descriptionEn: text('desc_en').notNull(),
    });
    const index = defineFts5Index({
      table: catalog,
      columns: ['titlePt', 'descriptionEn'],
      casing: 'snake_case',
    });
    expect(index.columnNames).toEqual(['title_pt', 'desc_en']);
    expect(index.migration()[0]).toContain('fts5("title_pt", "desc_en"');
  });

  it('fails fast on an invalid definition', () => {
    expect(() => defineFts5Index({ table: gamesTable, columns: [] })).toThrow(/at least one/);
    expect(() => defineFts5Index({ table: gamesTable, columns: ['nope'] })).toThrow(/'nope'/);
    expect(() => defineFts5Index({ table: gamesTable, columns: ['title', 'title'] })).toThrow(
      /duplicates/,
    );
    expect(() =>
      defineFts5Index({ table: gamesTable, columns: ['title'], prefixIndex: [0] }),
    ).toThrow(/prefixIndex/);
  });
});

describe('buildFts5Match', () => {
  it('quotes every term and applies the prefix policy', () => {
    expect(buildFts5Match('super mar', { mode: 'any' })).toBe('"super" OR "mar"*');
    expect(buildFts5Match('super mar', { mode: 'all', prefix: 'all' })).toBe('"super"* AND "mar"*');
    expect(buildFts5Match('super mar', { mode: 'all', prefix: 'none' })).toBe('"super" AND "mar"');
    expect(buildFts5Match('super mario', { mode: 'phrase' })).toBe('"super mario"*');
  });

  it('neutralises FTS5 syntax in user input', () => {
    expect(buildFts5Match('"x" NEAR(a b)', { mode: 'any', prefix: 'none' })).toBe(
      '"""x""" OR "NEAR(a" OR "b)"',
    );
    expect(buildFts5Match('a', { mode: 'any', columns: ['title', 'body'] })).toBe(
      '{"title" "body"} : ("a"*)',
    );
    expect(buildFts5Match('*** :: ()', { mode: 'any' })).toBeNull();
    expect(tokenizeFts5Query('  ação   -- jogo ')).toEqual(['ação', 'jogo']);
  });
});

describe('FTS5 with a snake_case Drizzle database', () => {
  it('searches columns named by the database casing', async () => {
    const snakeDb = drizzle(createClient({ url: ':memory:' }), { casing: 'snake_case' });
    const catalog = sqliteTable('catalog_items', {
      id: text().primaryKey(),
      titlePt: text().notNull(),
      titleEn: text().notNull(),
    });
    const catalogFts = defineFts5Index({
      table: catalog,
      columns: ['titlePt', 'titleEn'],
      casing: 'snake_case',
    });
    await snakeDb.run(
      sql.raw(
        'CREATE TABLE catalog_items (id TEXT PRIMARY KEY, title_pt TEXT NOT NULL, title_en TEXT NOT NULL)',
      ),
    );
    for (const statement of catalogFts.migration()) await snakeDb.run(sql.raw(statement));
    await snakeDb.insert(catalog).values([
      { id: 'c1', titlePt: 'Corrida Espacial', titleEn: 'Space Race' },
      { id: 'c2', titlePt: 'Aventura no Espaço', titleEn: 'Space Adventure' },
    ]);

    class CatalogSearch extends DrizzleSearchEndpoint {
      _meta = defineMeta({
        model: defineModel({
          tableName: 'catalog_items',
          schema: z.object({ id: z.string(), titlePt: z.string(), titleEn: z.string() }),
          primaryKeys: ['id'],
          table: catalog,
        }),
      });
      protected override fts5 = catalogFts;
    }
    const app = fromHono(new Hono());
    app.use('*', async (c, next) => {
      c.set('db' as never, snakeDb as never);
      await next();
    });
    registerCrud(app, '/catalog', { search: CatalogSearch });

    const res = await app.request('/catalog/search?q=espaco&highlight=true');
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as {
      result: Array<{
        item: { id: string; titlePt: string };
        highlights?: Record<string, string[]>;
      }>;
    };
    expect(body.result.map((hit) => hit.item.id)).toEqual(['c2']);
    expect(body.result[0].item.titlePt).toBe('Aventura no Espaço');
    expect(body.result[0].highlights?.titlePt).toEqual(['Aventura no <mark>Espaço</mark>']);
  });
});
