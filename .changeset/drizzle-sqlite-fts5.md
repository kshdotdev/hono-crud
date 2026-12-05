---
'@hono-crud/drizzle': patch
'hono-crud': patch
---

FTS5 full-text search for SQLite and Cloudflare D1 in `DrizzleSearchEndpoint`.

- `defineFts5Index({ table, columns })` describes an external-content FTS5 index once. `index.migration()` returns the statements for the virtual table, the insert/update/delete sync triggers and an initial `'rebuild'` (ready for a D1/wrangler or drizzle-kit migration); `dropMigration()` and `rebuild()` cover teardown and re-indexing. Defaults: `unicode61 remove_diacritics 2` tokenizer (case- and accent-insensitive) and `prefix='2 3'` indexes. A `casing` option matches `drizzle(client, { casing: 'snake_case' })` for columns declared without explicit names.
- `protected fts5 = index` on a Drizzle search endpoint switches it to an FTS5 `MATCH` ranked by `bm25()` in SQL (weighted by `fieldWeights`), before pagination, so pages are globally ordered and `total_count`/`minScore` are exact. The last term is a prefix by default (`fts5PrefixMatch: 'last' | 'all' | 'none'`), `any`/`all`/`phrase` map to `OR`/`AND`/phrase, and `?fields=` becomes an FTS5 column filter.
- User input is compiled to quoted FTS5 terms and bound as a parameter: FTS5 operators typed by users are plain text and never cause a syntax error.
- `?highlight=true` returns FTS5 `snippet()`s with the text HTML-escaped and matches wrapped in `highlightTag`.
- Soft-delete, filters and tenant scope apply exactly as on List (the shared WHERE builder is now `buildDrizzleListWhere`). A non-`sqlite` dialect or a searchable field that is not indexed is a 500 `CONFIGURATION_ERROR`.
- `hono-crud/internal` now exports the `SearchFieldConfig` and `SearchMode` types for adapters.
