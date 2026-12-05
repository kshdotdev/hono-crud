/**
 * FTS5 full-text search on SQLite (libsql): the shared scenario plus the
 * definition-time contract of `defineFts5Index` and the query compiler.
 * The same scenario runs on real D1 in tests/workers/d1-fts5.test.ts.
 */
import { buildFts5Match, defineFts5Index, tokenizeFts5Query } from '@hono-crud/drizzle';
import { createClient } from '@libsql/client';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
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
