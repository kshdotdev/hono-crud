/**
 * SQLite / Cloudflare D1 full-text search via FTS5.
 *
 * {@link defineFts5Index} describes an external-content FTS5 index over a
 * Drizzle table once; the same definition produces the migration SQL (virtual
 * table + sync triggers + initial rebuild) and drives
 * `DrizzleSearchEndpoint`'s ranked search path (`protected fts5 = index`).
 *
 * Edge-safe: plain string building plus drizzle `sql` templates — no Node
 * APIs. The user's search text is never spliced into SQL: it is compiled to
 * an FTS5 query expression in which every term is a quoted string
 * ({@link buildFts5Match}), and that expression is bound as a parameter.
 */
import { getTableColumns, getTableName, sql } from 'drizzle-orm';
import { toCamelCase, toSnakeCase } from 'drizzle-orm/casing';
import type { SearchMode } from 'hono-crud/internal';
import type { DrizzleTable } from './helpers';

/** Default FTS5 tokenizer: Unicode-aware, accent-insensitive (`ação` ≡ `acao`). */
export const DEFAULT_FTS5_TOKENIZE = 'unicode61 remove_diacritics 2';

/** Default FTS5 prefix indexes (fast `ab*` / `abc*` prefix queries). */
export const DEFAULT_FTS5_PREFIX_INDEX: readonly number[] = [2, 3];

/** Configuration accepted by {@link defineFts5Index}. */
export interface Fts5IndexConfig {
  /**
   * The Drizzle table whose rows are indexed. It becomes the FTS5
   * external-content table: the index stores only tokens, and reads row text
   * (for `snippet()`) back from this table.
   */
  table: DrizzleTable;
  /**
   * Model fields to index, in FTS5 column order (Drizzle property names; the
   * index uses their database column names). Text columns only.
   */
  columns: readonly string[];
  /** FTS5 virtual table name. Defaults to `<table>_fts`. */
  name?: string;
  /**
   * The `casing` your Drizzle database is created with (`drizzle(client, {
   * casing })`). Columns declared without an explicit name are then stored
   * under the converted name (`titlePt` → `title_pt`), and the generated SQL
   * must use it too. Omit when columns carry explicit names or no casing is
   * configured.
   */
  casing?: 'snake_case' | 'camelCase';
  /**
   * Integer column linking index rows to content rows (FTS5
   * `content_rowid`). Defaults to SQLite's implicit `rowid`, which is right
   * for any rowid table. Set it to a model field when the table has an
   * `INTEGER PRIMARY KEY` you want to name explicitly.
   */
  contentRowid?: string;
  /** FTS5 `tokenize` option. Defaults to {@link DEFAULT_FTS5_TOKENIZE}. */
  tokenize?: string;
  /**
   * FTS5 `prefix` option: token-prefix lengths to index for fast prefix
   * queries. Defaults to {@link DEFAULT_FTS5_PREFIX_INDEX}; `[]` disables
   * prefix indexes (prefix queries still work, just slower).
   */
  prefixIndex?: readonly number[];
}

/** An FTS5 index definition (see {@link defineFts5Index}). */
export interface Fts5Index {
  /** FTS5 virtual table name. */
  readonly name: string;
  /** The content table (the Drizzle table passed in). */
  readonly table: DrizzleTable;
  /** Content table's database name. */
  readonly tableName: string;
  /** Indexed model fields, in FTS5 column order. */
  readonly fields: readonly string[];
  /** Database column names of {@link fields}, in the same order. */
  readonly columnNames: readonly string[];
  /** Content-rowid model field, or `undefined` for SQLite's implicit `rowid`. */
  readonly contentRowid?: string;
  /** Database column name of {@link contentRowid} (`'rowid'` when unset). */
  readonly contentRowidColumn: string;
  /**
   * SQL statements that create the index, keep it in sync, and fill it from
   * existing rows: `CREATE VIRTUAL TABLE`, the insert/delete/update triggers,
   * and a `'rebuild'`. Idempotent (`IF NOT EXISTS`). Each entry is one
   * complete statement — run them in order (a D1 batch, a wrangler/drizzle-kit
   * migration file, or one `db.run(sql.raw(statement))` each).
   */
  migration(): string[];
  /** SQL statements that drop the triggers and the virtual table. */
  dropMigration(): string[];
  /**
   * The `'rebuild'` statement: re-reads every content row into the index.
   * Run it after bulk changes that bypass the triggers, or after a `VACUUM`
   * on a table without an `INTEGER PRIMARY KEY` (which may renumber rowids).
   */
  rebuild(): string;
}

/** Quotes an SQL identifier (`"…"`, inner quotes doubled). */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Quotes an SQL string literal (`'…'`, inner quotes doubled). */
function quoteString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function columnDbName(
  table: DrizzleTable,
  field: string,
  casing: Fts5IndexConfig['casing'],
): string {
  const columns = getTableColumns(table as unknown as Parameters<typeof getTableColumns>[0]);
  const column = columns[field] as { name?: unknown; keyAsName?: unknown } | undefined;
  if (!column || typeof column.name !== 'string') {
    throw new Error(
      `defineFts5Index: column '${field}' not found in table. Available columns: ${Object.keys(columns).join(', ')}`,
    );
  }
  // Drizzle applies the database's `casing` only to columns named after their key.
  if (column.keyAsName === true && casing === 'snake_case') return toSnakeCase(column.name);
  if (column.keyAsName === true && casing === 'camelCase') return toCamelCase(column.name);
  return column.name;
}

/**
 * Describes an external-content FTS5 index over a Drizzle SQLite/D1 table.
 * Validation runs at definition time and throws a plain `Error` (fail fast
 * at boot).
 *
 * @example
 * ```ts
 * export const gamesFts = defineFts5Index({
 *   table: games,
 *   columns: ['title', 'description'],
 * });
 * // migration: gamesFts.migration() → CREATE VIRTUAL TABLE + triggers
 * class GameSearch extends DrizzleSearchEndpoint {
 *   _meta = gameMeta;
 *   protected override fts5 = gamesFts;
 * }
 * ```
 */
export function defineFts5Index(config: Fts5IndexConfig): Fts5Index {
  const { table, columns } = config;
  if (columns.length === 0) {
    throw new Error('defineFts5Index: `columns` must list at least one field');
  }
  if (new Set(columns).size !== columns.length) {
    throw new Error('defineFts5Index: `columns` contains duplicates');
  }
  const prefixIndex = config.prefixIndex ?? DEFAULT_FTS5_PREFIX_INDEX;
  for (const length of prefixIndex) {
    if (!Number.isInteger(length) || length < 1 || length > 99) {
      throw new Error(`defineFts5Index: invalid prefixIndex length ${length} (1-99)`);
    }
  }

  const tableName = getTableName(table as unknown as Parameters<typeof getTableName>[0]);
  const name = config.name ?? `${tableName}_fts`;
  const columnNames = columns.map((field) => columnDbName(table, field, config.casing));
  const rowidColumn =
    config.contentRowid === undefined
      ? 'rowid'
      : columnDbName(table, config.contentRowid, config.casing);
  const tokenize = config.tokenize ?? DEFAULT_FTS5_TOKENIZE;

  const fts = quoteIdent(name);
  const content = quoteIdent(tableName);
  const rowid = config.contentRowid === undefined ? 'rowid' : quoteIdent(rowidColumn);
  const cols = columnNames.map(quoteIdent);
  const colList = cols.join(', ');
  const newValues = cols.map((col) => `new.${col}`).join(', ');
  const oldValues = cols.map((col) => `old.${col}`).join(', ');
  const trigger = (suffix: string) => quoteIdent(`${name}_${suffix}`);
  const deleteOld = `INSERT INTO ${fts}(${fts}, rowid, ${colList}) VALUES('delete', old.${rowid}, ${oldValues});`;
  const insertNew = `INSERT INTO ${fts}(rowid, ${colList}) VALUES (new.${rowid}, ${newValues});`;
  const watched = [...cols, ...(config.contentRowid === undefined ? [] : [rowid])].join(', ');

  const options = [
    `content=${quoteString(tableName)}`,
    `content_rowid=${quoteString(rowidColumn)}`,
    `tokenize=${quoteString(tokenize)}`,
    ...(prefixIndex.length > 0 ? [`prefix=${quoteString(prefixIndex.join(' '))}`] : []),
  ];

  const rebuildSql = `INSERT INTO ${fts}(${fts}) VALUES('rebuild')`;

  return {
    name,
    table,
    tableName,
    fields: [...columns],
    columnNames,
    contentRowid: config.contentRowid,
    contentRowidColumn: rowidColumn,
    migration: () => [
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${fts} USING fts5(${colList}, ${options.join(', ')})`,
      `CREATE TRIGGER IF NOT EXISTS ${trigger('ai')} AFTER INSERT ON ${content} BEGIN ${insertNew} END`,
      `CREATE TRIGGER IF NOT EXISTS ${trigger('ad')} AFTER DELETE ON ${content} BEGIN ${deleteOld} END`,
      `CREATE TRIGGER IF NOT EXISTS ${trigger('au')} AFTER UPDATE OF ${watched} ON ${content} BEGIN ${deleteOld} ${insertNew} END`,
      rebuildSql,
    ],
    dropMigration: () => [
      `DROP TRIGGER IF EXISTS ${trigger('ai')}`,
      `DROP TRIGGER IF EXISTS ${trigger('ad')}`,
      `DROP TRIGGER IF EXISTS ${trigger('au')}`,
      `DROP TABLE IF EXISTS ${fts}`,
    ],
    rebuild: () => rebuildSql,
  };
}

// ============================================================================
// Query compilation
// ============================================================================

/** Which search terms get FTS5 prefix matching (`term*`). */
export type Fts5PrefixMatch = 'last' | 'all' | 'none';

/** Options for {@link buildFts5Match}. */
export interface Fts5MatchOptions {
  /** `any` → OR, `all` → AND, `phrase` → one phrase. */
  mode: SearchMode;
  /** Prefix-match policy. Defaults to `'last'` (search-as-you-type). */
  prefix?: Fts5PrefixMatch;
  /**
   * Restrict the match to these FTS5 column names (an FTS5 column filter).
   * Omit to search every indexed column.
   */
  columns?: readonly string[];
}

/** Quotes an FTS5 string (`"…"`, inner quotes doubled). */
function quoteFts5(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Splits user input into FTS5 terms: whitespace-separated chunks that contain
 * at least one letter or digit (pure punctuation yields no FTS5 token).
 */
export function tokenizeFts5Query(query: string): string[] {
  return query
    .split(/\s+/)
    .map((term) => term.trim())
    .filter((term) => /[\p{L}\p{N}]/u.test(term));
}

/**
 * Compiles user search text into a safe FTS5 query expression, or `null`
 * when it contains no searchable term.
 *
 * Every term is emitted as a quoted FTS5 string, so FTS5 operators typed by
 * the user (`AND`, `OR`, `NOT`, `NEAR`, `*`, `^`, `:`, parentheses, column
 * filters) are inert text and the expression is always syntactically valid —
 * malformed input can never surface as an `fts5: syntax error`. Prefix
 * matching appends `*` outside the quotes.
 */
export function buildFts5Match(query: string, options: Fts5MatchOptions): string | null {
  const terms = tokenizeFts5Query(query);
  if (terms.length === 0) return null;
  const prefix = options.prefix ?? 'last';
  const star = (index: number, count: number) =>
    prefix === 'all' || (prefix === 'last' && index === count - 1) ? '*' : '';

  let expression: string;
  if (options.mode === 'phrase') {
    expression = `${quoteFts5(terms.join(' '))}${star(0, 1)}`;
  } else {
    const joiner = options.mode === 'all' ? ' AND ' : ' OR ';
    expression = terms.map((term, i) => `${quoteFts5(term)}${star(i, terms.length)}`).join(joiner);
  }

  if (options.columns && options.columns.length > 0) {
    const columnSpec = options.columns.map(quoteFts5).join(' ');
    return `{${columnSpec}} : (${expression})`;
  }
  return expression;
}

// ============================================================================
// Search query pieces (consumed by DrizzleSearchEndpoint)
// ============================================================================

/** Selection key carrying the bm25 rank on each fetched row. */
export const FTS5_RANK_KEY = '__fts5_rank';
/** Selection key prefix carrying the `snippet()` of each indexed column. */
export const FTS5_SNIPPET_KEY = '__fts5_snippet_';

const HITS_ALIAS = 'fts5_hits';
const SNIPPET_OPEN = '\u0001';
const SNIPPET_CLOSE = '\u0002';

/**
 * Builds the `(SELECT rowid, bm25(…), snippet(…) FROM fts WHERE fts MATCH ?)`
 * join source plus the join condition and the extra selection that exposes
 * the rank and per-column snippets on each row.
 */
export function buildFts5Hits(
  index: Fts5Index,
  match: string,
  weights: readonly number[],
  snippetTokens: number,
) {
  const fts = sql.identifier(index.name);
  const alias = sql.identifier(HITS_ALIAS);
  const weightSql = sql.join(
    weights.map((weight) => sql.raw(String(weight))),
    sql.raw(', '),
  );
  const snippets = index.columnNames.map(
    (_, i) =>
      sql`snippet(${fts}, ${sql.raw(String(i))}, ${SNIPPET_OPEN}, ${SNIPPET_CLOSE}, ${'…'}, ${sql.raw(String(snippetTokens))}) AS ${sql.identifier(`s${i}`)}`,
  );
  const source = sql`(SELECT ${fts}.rowid AS ${sql.identifier('fts_rowid')}, bm25(${fts}, ${weightSql}) AS ${sql.identifier('fts_rank')}, ${sql.join(snippets, sql.raw(', '))} FROM ${fts} WHERE ${fts} MATCH ${match}) AS ${alias}`;

  const contentRowid =
    index.contentRowid === undefined
      ? sql`${sql.identifier(index.tableName)}.rowid`
      : sql`${sql.identifier(index.tableName)}.${sql.identifier(index.contentRowidColumn)}`;

  const rank = sql<number>`${alias}.${sql.identifier('fts_rank')}`;
  const selection: Record<string, unknown> = { [FTS5_RANK_KEY]: rank };
  index.columnNames.forEach((_, i) => {
    selection[`${FTS5_SNIPPET_KEY}${i}`] = sql<string>`${alias}.${sql.identifier(`s${i}`)}`;
  });

  return {
    source,
    on: sql`${alias}.${sql.identifier('fts_rowid')} = ${contentRowid}`,
    rank,
    selection,
  };
}

/**
 * Maps an FTS5 bm25 rank (lower = better, typically negative) to a 0..1
 * score: `s / (1 + s)` with `s = max(0, -rank)`. Monotonic, so ordering by
 * score equals ordering by rank.
 */
export function fts5RankToScore(rank: number): number {
  const s = Math.max(0, -rank);
  return s / (1 + s);
}

/** The bm25 rank threshold equivalent to a minimum 0..1 score. */
export function fts5MinScoreToRank(minScore: number): number {
  const m = Math.min(Math.max(minScore, 0), 0.999999);
  return -(m / (1 - m));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Turns a raw FTS5 snippet (sentinel-marked) into display HTML: the text is
 * HTML-escaped and matches are wrapped in `<tag>…</tag>`. Returns `null` when
 * the snippet contains no match (the column did not match).
 */
export function renderFts5Snippet(raw: unknown, tag: string): string | null {
  if (typeof raw !== 'string' || !raw.includes(SNIPPET_OPEN)) return null;
  return escapeHtml(raw)
    .split(SNIPPET_OPEN)
    .join(`<${tag}>`)
    .split(SNIPPET_CLOSE)
    .join(`</${tag}>`);
}
