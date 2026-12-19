# Advanced Features

This document covers all advanced hono-crud features with code examples.

The samples below share this setup — an in-memory `users` resource:

<!-- docs-typecheck:prelude -->
```typescript
import { Hono } from 'hono';
import { z } from 'zod';
import { defineMeta, defineModel, defineModels, fromHono, registerCrud } from 'hono-crud';
import {
  MemoryCreateEndpoint,
  MemoryListEndpoint,
  MemoryReadEndpoint,
  MemoryUpdateEndpoint,
} from '@hono-crud/memory';

const UserSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.email(),
  role: z.enum(['admin', 'user']),
  status: z.string(),
  age: z.number(),
  createdAt: z.string(),
  deletedAt: z.date().nullable().optional(),
});

const userMeta = defineMeta({
  model: defineModel({
    tableName: 'users',
    schema: UserSchema,
    primaryKeys: ['id'],
  }),
});

const app = fromHono(new Hono());
```

---

## Soft Delete & Restore

Mark records as deleted instead of removing them. Requires a `deletedAt` field in your schema (see `UserSchema` above).

```typescript
const UserModel = defineModel({
  tableName: 'users',
  schema: UserSchema, // includes `deletedAt: z.date().nullable().optional()`
  primaryKeys: ['id'],
  softDelete: true,
  // Or with custom config:
  // softDelete: {
  //   field: 'deletedAt',
  //   allowQueryDeleted: true,
  //   queryParam: 'withDeleted',
  // },
});
```

**Query parameters:**
- `?withDeleted=true` - Include soft-deleted records
- `?onlyDeleted=true` - Show only soft-deleted records

**Restore endpoint:**

```typescript
import { MemoryRestoreEndpoint } from '@hono-crud/memory';

class UserRestore extends MemoryRestoreEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Restore a deleted user' };
}

registerCrud(app, '/users', {
  // ...other endpoints
  restore: UserRestore,
});
// Registers: POST /users/:id/restore
```

---

## Relations

Define relationships between models and load them with `?include=`. Author every
cross-referencing model in ONE `defineModels` call — relations reference sibling
registry keys, so a circular graph (users↔posts) needs no declaration ordering:

<!-- docs-typecheck:prelude -->
```typescript
const PostSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  content: z.string(),
  authorId: z.uuid(),
});

const models = defineModels({
  users: {
    tableName: 'users',
    schema: UserSchema,
    primaryKeys: ['id'],
    relations: {
      posts: { type: 'hasMany', model: 'posts', foreignKey: 'authorId' },
    },
  },
  posts: {
    tableName: 'posts',
    schema: PostSchema,
    primaryKeys: ['id'],
    relations: {
      author: { type: 'belongsTo', model: 'users', foreignKey: 'authorId', localKey: 'id' },
    },
  },
});

const relationUserMeta = defineMeta({ model: models.users });
const relationPostMeta = defineMeta({ model: models.posts });
```

`defineModels` eagerly wires the graph at the call site:

- **`relation.schema` is auto-populated** from the target sibling's schema, so
  the emitted OpenAPI documents every allow-listed `?include=` response shape
  (and nested-write bodies validate against it) without hand-supplying schemas.
- **`relation.table` is auto-populated** from the sibling's model-level `table`
  (what the Drizzle adapter resolves includes with) — no more hand-copying
  table refs per relation. Explicitly-authored `schema`/`table` always win.
- **`model` is checked against the sibling keys at compile time** — a typo like
  `model: 'postz'` is a compile error, and dynamically-built maps that escape
  static checking fail fast at setup with one aggregated `Error` (with a
  did-you-mean suggestion).
- **Column-name fields are checked against the direction-correct schema at
  compile time**: for `hasOne`/`hasMany`, `foreignKey` must be a key of the
  RELATED sibling's schema and `localKey` a key of the authoring model's; for
  `belongsTo` both flip (the local row holds the FK); `scope.tenantField` /
  `scope.softDeleteField` always name RELATED columns (they filter the related
  rows on `?include=`). A typo'd FK column — which would otherwise silently
  load empty includes at runtime — is now a compile error. Wide (un-narrowed)
  schemas degrade to permissive `string`.
- **Off-registry targets** (another package's model, polymorphic tables) opt
  out per relation with `external: true` and author a raw `RelationConfig` —
  sibling-key and column-name checking are both off for that relation.

The knobs live on the optional second argument (`DefineModelsConfig`):
`autoPopulateSchema` / `autoPopulateTable` (default `true`),
`overwriteExplicit` (default `false`), `onUnknownModel: 'throw' | 'ignore'`,
and `freeze`. To compose registries across files, `defineModelsExtending`
wires a new map against an already-wired base map (acyclic across calls; a
true cycle belongs in one `defineModels` call). Standalone `defineModel`
remains for single models — there you supply `relation.schema`/`table` by
hand when you want documented includes.

**Enable on endpoints:**

```typescript
class UserList extends MemoryListEndpoint {
  _meta = relationUserMeta;
  allowedIncludes = ['posts'];
}

class UserRead extends MemoryReadEndpoint {
  _meta = relationUserMeta;
  allowedIncludes = ['posts'];
}
```

**Query:**
```
GET /users?include=posts,profile
GET /users/123?include=posts
```

### Typed relation names

Relation names declared through `defineModel` or `defineModels` are captured
as literal types, so the authoring surfaces reject typos at compile time:

<!-- docs-typecheck:skip intentionally-broken sample demonstrating the compile error; the rejection itself is pinned by tests/types -->
```typescript
crud(relationUserMeta).list().include('posts'); // ✅
crud(relationUserMeta).list().include('psots'); // ❌ compile error
```

The same applies to the functional API's `allowedIncludes`, the config API's
`includes`, and the nested-write allow-lists (`nestedCreate`/`nestedWrites`).
`RelationNamesOf<M>` and `FieldsOf<M>` (exported from `hono-crud`) expose the
literal unions for your own generic code.

Two boundaries to know about:

- **Checking stops at the authoring surface.** Response objects are not
  relation-aware on the server side (`data.posts` does not statically type) —
  the runtime Zod response schema and the emitted OpenAPI spec carry the
  included relation shapes instead, so generated API clients see them. That
  holds automatically for `defineModels` graphs (auto-populated `schema`);
  with standalone `defineModel` it requires the hand-supplied
  `relation.schema` — a relation without one is omitted from the documented
  response shape.
- **Generic wrapper code degrades gracefully.** In a helper typed against
  bare `MetaInput`, the unions collapse to `string`: every name is accepted
  (and none autocomplete), exactly like before. Runtime `?include=` handling
  is unchanged either way — unknown names in the query string are silently
  skipped, never a 400.

### Relation Types

| Type | Description | Example |
|------|-------------|---------|
| `hasOne` | One-to-one (parent side) | User has one Profile |
| `hasMany` | One-to-many (parent side) | User has many Posts |
| `belongsTo` | Many-to-one (child side) | Post belongs to User |

---

## Nested Writes

Create or update related records in a single request.

```typescript
class UserCreate extends MemoryCreateEndpoint {
  _meta = userMeta;
  allowNestedCreate = ['profile', 'posts'];
}

class UserUpdate extends MemoryUpdateEndpoint {
  _meta = userMeta;
  allowNestedWrites = ['profile'];
}
```

**Request:**
```json
POST /users
{
  "name": "Alice",
  "email": "alice@example.com",
  "profile": {
    "bio": "Developer",
    "avatar": "https://example.com/alice.jpg"
  },
  "posts": [
    { "title": "Hello World", "content": "My first post" }
  ]
}
```

---

## Batch Operations

Process multiple records in a single request.

```typescript
import {
  MemoryBatchCreateEndpoint,
  MemoryBatchUpdateEndpoint,
  MemoryBatchDeleteEndpoint,
  MemoryBatchRestoreEndpoint,
} from '@hono-crud/memory';

class UserBatchCreate extends MemoryBatchCreateEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Batch create users' };
  maxBatchSize = 100;
}

class UserBatchUpdate extends MemoryBatchUpdateEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Batch update users' };
  maxBatchSize = 100;
  allowedUpdateFields = ['name', 'role'];
}

class UserBatchDelete extends MemoryBatchDeleteEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Batch delete users' };
  maxBatchSize = 100;
}

class UserBatchRestore extends MemoryBatchRestoreEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Batch restore users' };
  maxBatchSize = 100;
}

registerCrud(app, '/users', {
  // ...standard endpoints
  batchCreate: UserBatchCreate,
  batchUpdate: UserBatchUpdate,
  batchDelete: UserBatchDelete,
  batchRestore: UserBatchRestore,
});
```

**Endpoints generated:**
- `POST /users/batch` - Batch create
- `PATCH /users/batch` - Batch update
- `DELETE /users/batch` - Batch delete
- `POST /users/batch/restore` - Batch restore

**Batch create request:**
```json
POST /users/batch
{
  "items": [
    { "name": "Alice", "email": "alice@example.com", "role": "admin" },
    { "name": "Bob", "email": "bob@example.com", "role": "user" }
  ]
}
```

**Batch update request:**
```json
PATCH /users/batch
{
  "items": [
    { "id": "uuid-1", "data": { "role": "admin" } },
    { "id": "uuid-2", "data": { "role": "user" } }
  ]
}
```

---

## Upsert

Create or update a record based on unique keys.

```typescript
import { MemoryUpsertEndpoint } from '@hono-crud/memory';

const CategorySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string(),
  sortOrder: z.number(),
});

const categoryMeta = defineMeta({
  model: defineModel({
    tableName: 'categories',
    schema: CategorySchema,
    primaryKeys: ['id'],
  }),
});

class CategoryUpsert extends MemoryUpsertEndpoint {
  _meta = categoryMeta;
  schema = { tags: ['Categories'], summary: 'Upsert a category' };
  upsertKeys = ['name']; // Match on these fields
}

registerCrud(app, '/categories', {
  upsert: CategoryUpsert,
});
// Registers: POST /categories/upsert
```

**Request:**
```json
POST /categories/upsert
{ "name": "Technology", "description": "Tech posts", "sortOrder": 1 }
```

If a category with `name: "Technology"` exists, it's updated. Otherwise, it's created.

---

## Versioning

Track record version history with rollback support.

```typescript
import { MemoryVersioningStorage } from 'hono-crud/versioning';
import { createStorageMiddleware } from 'hono-crud/storage';

// Setup storage (recommended: per-request injection, edge-safe; on a
// long-lived server, `setVersioningStorage()` once is the alternative)
app.use('*', createStorageMiddleware({
  versioningStorage: new MemoryVersioningStorage(),
}));

// Enable in model
const UserModel = defineModel({
  tableName: 'users',
  schema: UserSchema,
  primaryKeys: ['id'],
  versioning: true,
  // Or: versioning: { maxVersions: 50, trackChangedBy: true }
});
```

**Version endpoints** (each adapter package ships its own variants — shown here for `@hono-crud/memory`):

```typescript
import {
  MemoryVersionHistoryEndpoint,
  MemoryVersionReadEndpoint,
  MemoryVersionCompareEndpoint,
  MemoryVersionRollbackEndpoint,
} from '@hono-crud/memory';

class UserVersionHistory extends MemoryVersionHistoryEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Version history' };
}

class UserVersionRead extends MemoryVersionReadEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Read specific version' };
}

class UserVersionCompare extends MemoryVersionCompareEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Compare versions' };
}

class UserVersionRollback extends MemoryVersionRollbackEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Rollback to version' };
}

registerCrud(app, '/users', {
  versionHistory: UserVersionHistory,
  versionRead: UserVersionRead,
  versionCompare: UserVersionCompare,
  versionRollback: UserVersionRollback,
});
// Registers:
//   GET  /users/:id/versions
//   GET  /users/:id/versions/compare
//   GET  /users/:id/versions/:version
//   POST /users/:id/versions/:version/rollback
```

---

## Audit Logging

Track who changed what and when.

```typescript
import { MemoryAuditLogStorage } from 'hono-crud/audit';
import { createStorageMiddleware } from 'hono-crud/storage';

// Setup storage (recommended: per-request injection, edge-safe; on a
// long-lived server, `setAuditStorage()` once is the alternative)
app.use('*', createStorageMiddleware({
  auditStorage: new MemoryAuditLogStorage(),
}));

// Enable in model
const UserModel = defineModel({
  tableName: 'users',
  schema: UserSchema,
  primaryKeys: ['id'],
  audit: true,
  // Or: audit: { trackChanges: true, excludeFields: ['password'] }
});
```

Audit entries include: action type, table, record ID, user ID, timestamp, and optionally the field-level changes.

For a durable, cross-isolate audit log on Cloudflare D1 / any SQL database, swap `MemoryAuditLogStorage` for `DrizzleAuditLogStorage` from `@hono-crud/drizzle`. One shared table backs every audited model (rows discriminated by the model's `tableName`); `getAll` filters (tableName, action, userId, inclusive date range) run as real SQL `WHERE` clauses:

```typescript
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { DrizzleAuditLogStorage } from '@hono-crud/drizzle';
import { setAuditStorage } from 'hono-crud/audit';

// The audit table DrizzleAuditLogStorage reads/writes. Property names are fixed;
// the DB column names are free. `sqliteAuditLogTable()` returns exactly this —
// mirror it for Postgres/MySQL.
const auditLogs = sqliteTable('audit_logs', {
  id: text('id').primaryKey(),
  tableName: text('table_name').notNull(),
  recordId: text('record_id').notNull(),
  action: text('action').notNull(),
  timestamp: integer('timestamp').notNull(),
  userId: text('user_id'),
  record: text('record'),
  previousRecord: text('previous_record'),
  changes: text('changes'),
  metadata: text('metadata'),
});

const auditDb = drizzle(createClient({ url: ':memory:' }));
setAuditStorage(new DrizzleAuditLogStorage({ db: auditDb, table: auditLogs }));
```

---

## Full-Text Search

Weighted search with highlighting across multiple fields.

```typescript
import { MemorySearchEndpoint } from '@hono-crud/memory';

class UserSearch extends MemorySearchEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Search users' };
  searchFields = ['name', 'email'];
}

registerCrud(app, '/users', {
  search: UserSearch,
});
// Registers: GET /users/search
```

**Query:**
```
GET /users/search?q=alice&fields=name,email&highlight=true
```

For list endpoints, use `searchFields`:

```typescript
class UserList extends MemoryListEndpoint {
  _meta = userMeta;
  searchFields = ['name', 'email'];
}

// Query: GET /users?search=alice
```

### SQLite / Cloudflare D1: FTS5

Without an index, Drizzle search on SQLite matches substrings and scores only
the rows of the current page. Give the search endpoint an FTS5 index and it
matches through SQLite's full-text engine instead (D1 ships FTS5): rows are
ranked by `bm25()` in SQL before pagination, the last term is a prefix
(`super mar` finds "Super Mario"), case and accents are ignored (`acao` finds
"Ação"), and highlights come from FTS5 `snippet()`.

Describe the index once with `defineFts5Index()`. The same definition
produces the migration and drives the endpoint:

```typescript
import { DrizzleSearchEndpoint, defineFts5Index } from '@hono-crud/drizzle';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

const games = sqliteTable('games', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  genre: text('genre').notNull(),
  deletedAt: integer('deleted_at'),
});

export const gamesFts = defineFts5Index({
  table: games,
  columns: ['title', 'description'], // model fields, in FTS5 column order
  // name: 'games_fts',                         (default: `<table>_fts`)
  // tokenize: 'unicode61 remove_diacritics 2', (default)
  // prefixIndex: [2, 3],                       (default; [] to disable)
  // casing: 'snake_case', when the database is drizzle(client, { casing: 'snake_case' })
});

const gameMeta = defineMeta({
  model: defineModel({
    tableName: 'games',
    schema: z.object({
      id: z.string(),
      title: z.string(),
      description: z.string(),
      genre: z.string(),
      deletedAt: z.number().nullable().optional(),
    }),
    primaryKeys: ['id'],
    table: games,
    softDelete: { field: 'deletedAt' },
  }),
});

class GameSearch extends DrizzleSearchEndpoint {
  _meta = gameMeta;
  protected override fts5 = gamesFts;
  protected override fieldWeights = { title: 3, description: 1 }; // bm25 column weights
  protected override filterFields = ['genre'];
  // protected override fts5PrefixMatch = 'all'; ('last' default, 'all', 'none')
}

registerCrud(app, '/games', { search: GameSearch });
// GET /games/search?q=super%20mar&genre=platformer&highlight=true
```

**Migration.** `gamesFts.migration()` returns the statements that create the
external-content FTS5 table, the insert/update/delete triggers that keep it
in sync with `games`, and a `'rebuild'` that indexes rows that already exist.
Each entry is one complete statement, so they work as a D1 migration file
(`wrangler d1 migrations create`, then paste them separated by `;`), a
drizzle-kit custom migration (`drizzle-kit generate --custom`, separated by
`--> statement-breakpoint`), or one `db.run(sql.raw(statement))` each.
`gamesFts.dropMigration()` undoes it and `gamesFts.rebuild()` re-indexes
after writes that bypass the triggers.

How it behaves:

- **Ranking:** `bm25()` with one weight per indexed column, taken from
  `fieldWeights` / `searchableFields`, best first, primary key as the
  tie-break. An explicit `?sort=` (or `defaultSort`) orders first and the rank
  breaks ties, so leave `defaultSort` unset for relevance order. `score` is
  `s / (1 + s)` with `s = -bm25`, so `minScore` filters in SQL and
  `total_count` stays exact.
- **Query safety:** user input is split on whitespace and every term is
  passed as a quoted FTS5 string, so FTS5 syntax typed by users (`AND`, `OR`,
  `NEAR`, `*`, `:`, `{col}`, quotes, parentheses) is plain text, and the
  expression is bound as a parameter. Malformed input never becomes a 500.
  Input with no letters or digits returns an empty result.
- **Modes:** `any` → `OR`, `all` → `AND` (each term in any column), `phrase`
  → one phrase. `?fields=title` becomes an FTS5 column filter.
- **Highlights** (`?highlight=true`): one snippet per matching column, with
  the text HTML-escaped and matches wrapped in `highlightTag` (`<mark>`).
  `matchedFields` lists the columns whose snippet matched.
- **Same rows as List:** soft-delete, filters and tenant scope apply as
  usual (soft-deleted rows stay in the index and are filtered out).
- Searchable fields default to the indexed columns; configuring a searchable
  field that is not indexed, or using `fts5` with a non-`sqlite` dialect, is
  a 500 `CONFIGURATION_ERROR`.
- The index uses SQLite's implicit `rowid` of the content table. A `VACUUM`
  can renumber rowids of a table without an `INTEGER PRIMARY KEY`; run
  `gamesFts.rebuild()` afterwards, or point `contentRowid` at an
  `INTEGER PRIMARY KEY` column.
- D1 cannot `wrangler d1 export` a database that has virtual tables: run
  `dropMigration()`, export, then `migration()` again.

---

## Aggregation

Compute sum, count, avg, min, max with grouping.

```typescript
import { MemoryAggregateEndpoint } from '@hono-crud/memory';

class UserAggregate extends MemoryAggregateEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Aggregate user data' };
}

registerCrud(app, '/users', {
  aggregate: UserAggregate,
});
// Registers: GET /users/aggregate
```

**Query** (one query param per operation: `count`, `sum`, `avg`, `min`, `max`, `countDistinct`):
```
GET /users/aggregate?count=id&avg=age&groupBy=role
GET /users/aggregate?count=*&groupBy=role&orderBy=count&orderDirection=desc&limit=10&offset=10
GET /users/aggregate?count=*&withDeleted=true
```

`limit` and `offset` page grouped results (`totalGroups` reports the count
before paging); `limit` must be a positive integer and `offset` a
non-negative one (`400 VALIDATION_ERROR` otherwise), and a `limit`
above `maxLimit` (default 1000) is `400 AGGREGATION_ERROR`. On a soft-delete
model, `?withDeleted=true` (the model's `softDelete.queryParam`) includes
deleted rows, unless the model sets `allowQueryDeleted: false`.

Other query params filter by equality (`?role=admin`). By default every model
field is filterable except `fieldEncryption` fields and the multi-tenant field;
set `filterFields` (or `aggregate: { fields }` with
`defineEndpoints`) to narrow it. Values are converted and checked against the
field type like list filters, so `?role=admn` on an enum field is
`400 VALIDATION_ERROR`, and query keys that aren't filterable fields are
ignored.

On the Prisma adapter, `countDistinct` and `having` are computed in memory:
the matching rows are read with `findMany` first, because Prisma's `aggregate`
/ `groupBy` has no distinct count and the adapter does not translate `having`.
Narrow such a request with filters when the table is large. Everything else
(`count=*`, `count=<field>`, `sum`, `avg`, `min`, `max`, grouped or not) is
computed by the database; grouped results are then ordered and paged in
memory, and if the database call fails the adapter falls back to reading the
rows.

Prisma returns a BigInt column's values as JS bigints, which JSON cannot
carry, so the Prisma adapter converts them. A BigInt group key is a string
(`{ "ownerId": "9007199254740993" }`): exact at any size, and the form every
group key has on the memory and drizzle adapters. `sum`, `min` and `max` over
a BigInt column are numbers, as the response schema declares: exact up to
`Number.MAX_SAFE_INTEGER` (2^53 − 1) and rounded to the nearest double beyond
it, so a value's type never depends on its size. Don't read the `min` / `max`
of a BigInt id column (a snowflake id, say) as the id itself; group by the
column when you need its exact value. Where aggregates are computed from the
rows instead (the memory and drizzle adapters, and `countDistinct` / `having`
requests on Prisma), only JS numbers are summed and compared: `sum` over a
column of JS bigints is 0 and its `min` / `max` are `null`.

---

## Export / Import

Export and import records as CSV or JSON.

```typescript
import { MemoryExportEndpoint, MemoryImportEndpoint } from '@hono-crud/memory';

class UserExport extends MemoryExportEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Export users' };
}

class UserImport extends MemoryImportEndpoint {
  _meta = userMeta;
  schema = { tags: ['Users'], summary: 'Import users' };
}

registerCrud(app, '/users', {
  export: UserExport,
  import: UserImport,
});
// Registers: GET /users/export and POST /users/import
```

**Export:**
```
GET /users/export?format=csv
GET /users/export?format=json&fields=id,name,email
```

**Import modes** (`?mode=`):
- `create` - Create new records only (fails on duplicates)
- `upsert` - Create or update (matched by `upsertKeys`)

---

## Computed Fields

Virtual fields calculated at runtime, not stored in the database. Each entry
(`ComputedFieldConfig`) takes a `compute` function, an optional Zod `schema`
(for OpenAPI documentation), and an optional `dependsOn` list used to skip
computation when none of those fields were selected.

```typescript
const PersonSchema = z.object({
  id: z.uuid(),
  firstName: z.string(),
  lastName: z.string(),
  birthDate: z.string(),
  status: z.string(),
  emailVerified: z.boolean(),
});

const PersonModel = defineModel({
  tableName: 'people',
  schema: PersonSchema,
  primaryKeys: ['id'],
  computedFields: {
    fullName: {
      schema: z.string(),
      dependsOn: ['firstName', 'lastName'],
      compute: (record) => `${record.firstName} ${record.lastName}`,
    },
    age: {
      schema: z.number(),
      dependsOn: ['birthDate'],
      compute: (record) => {
        const birth = new Date(record.birthDate);
        const today = new Date();
        return today.getFullYear() - birth.getFullYear();
      },
    },
    isActive: {
      schema: z.boolean(),
      compute: (record) => record.status === 'active' && record.emailVerified,
    },
  },
});
```

Computed fields are automatically included in read/list responses.

---

## Stored Row vs Response Shape

A model's `schema` is its public shape: what OpenAPI documents, what request
bodies validate against, and what responses carry. The row the adapter reads
can be wider — a column that must never leave the server, or a JSON text column
the schema declares as an array. With a Drizzle `table`, hono-crud types that
row as `table.$inferSelect` (`InferModelRow<typeof Model>`); other adapters fall
back to the schema type.

- `serializer`, `computedFields`, `policies`, and every `after` hook receive the
  **row**.
- Responses are **projected** onto the schema's fields (plus computed fields,
  relations, and managed timestamp / soft-delete / version columns) after the
  serializer runs, so an undeclared column never reaches the client — even when
  a serializer spreads the row. `transform` receives that projected shape. The
  same rule covers import results, bulk-patch `records`, export, version
  snapshots and diffs, and `?include=` rows of a relation that declares a
  `schema` (projected onto that schema alone).
- Events and `after` hooks still carry the row, so a subscriber can read a
  server-only column. The SSE subscribe handler strips only its `excludeFields`
  and does not project.
- `If-Match` on update is checked against the representation a plain read's
  `ETag` is computed from: the row masked by `policies.fields`, then finalized.
  An ETag from a read with `?fields=` or `?include=`, or from a Read endpoint
  whose own `after` or `transform` reshapes the record, won't match.

```typescript
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';

const attachmentsTable = sqliteTable('attachments', {
  id: text('id').primaryKey(),
  filename: text('filename').notNull(),
  r2Key: text('r2_key').notNull(), // server-only
  tags: text('tags').notNull(), // JSON text
});

const AttachmentModel = defineModel({
  tableName: 'attachments',
  schema: z.object({ id: z.string(), filename: z.string(), tags: z.array(z.string()) }),
  primaryKeys: ['id'],
  table: attachmentsTable,
  // `row` is the table row: `row.tags` is the JSON text, `row.r2Key` is readable.
  // Spreading the row is safe — the projection drops `r2Key` from the response.
  serializer: (row) => ({ ...row, tags: JSON.parse(row.tags) as string[] }),
});
```

---

## Field Selection

Allow clients to select which fields to return.

```typescript
class UserList extends MemoryListEndpoint {
  _meta = userMeta;
  fieldSelectionEnabled = true;
}

class UserRead extends MemoryReadEndpoint {
  _meta = userMeta;
  fieldSelectionEnabled = true;
}
```

**Query:**
```
GET /users?fields=id,name,email
GET /users/123?fields=id,name
```

---

## Events & Webhooks

Event emitter for CRUD operations with webhook delivery.

### Event Emitter

```typescript
import { CrudEventEmitter } from 'hono-crud/events';
import { createStorageMiddleware } from 'hono-crud/storage';

// Inject per-request (recommended on edge runtimes; `setEventEmitter()` is the
// long-lived-server compatibility option)
const events = new CrudEventEmitter();
app.use('*', createStorageMiddleware({ eventEmitter: events }));

// Subscribe to specific events
events.on('users', 'created', (event) => {
  console.log('User created:', event.recordId);
});

// Subscribe to all events on a table
events.onTable('users', (event) => {
  console.log(`User ${event.type}:`, event.recordId);
});

// Subscribe to all events
events.onAny((event) => {
  console.log(`${event.type} on ${event.table}:`, event.recordId);
});
```

### Event types

Every mutation verb emits a `CrudEventPayload` (`{ type, table, recordId, data,
previousData?, userId?, tenantId?, organizationId?, timestamp, metadata? }`).
The full `CrudEventType` vocabulary — all past-tense — is:

| Verb | Event `type` | Payload notes |
|---|---|---|
| create | `created` | `data` = new record |
| update | `updated` | `data` = new record, `previousData` = pre-update record |
| delete | `deleted` | `previousData` = pre-delete record |
| restore | `restored` | `data` = restored record |
| upsert | `upserted` | `data` = record; `metadata.created` = `true` on the create branch, `false` on update (with `previousData`) |
| clone | `cloned` | `data` = new clone |
| import | `imported` | one event **per row**; `metadata.status` = `'created'` \| `'updated'` |
| bulk-patch | `bulk_patched` | one event **per affected record** (fires only when the adapter surfaces the patched rows) |
| batch-create | `batch_created` | one event **per record** |
| batch-update | `batch_updated` | one event **per record** |
| batch-delete | `batch_deleted` | one event **per record**, record under `previousData` |
| batch-restore | `batch_restored` | one event **per record** |
| batch-upsert | `batch_upserted` | one event **per record**; `metadata.created` per record |

Batch verbs fan out one event per record — `recordId`/`data` are singular, so a
batch is never a single event — exactly as audit fans out one entry per record.
Records always carry the decrypted (plaintext) representation, so a `fieldEncryption`
model streams the same shape to subscribers on every verb. Webhook filters use
`table:type` (e.g. `users:upserted`, `users:batch_created`).

### Webhooks

```typescript
import { CrudEventEmitter, registerWebhooks } from 'hono-crud/events';
import { createStorageMiddleware } from 'hono-crud/storage';

const events = new CrudEventEmitter();
app.use('*', createStorageMiddleware({ eventEmitter: events }));

// Webhook signing secret — load from your secret store
// (e.g. `env()` from 'hono/adapter')
declare const WEBHOOK_SECRET: string;

registerWebhooks({
  emitter: events,
  endpoints: [
    {
      url: 'https://hooks.example.com/crud',
      secret: WEBHOOK_SECRET,
      events: ['users:created', 'users:updated'],
      retries: 2,
      timeoutMs: 10000,
    },
  ],
});
```

Webhooks are signed with HMAC-SHA256 using the Web Crypto API (edge-safe). The signature is included in the `X-Webhook-Signature` header.

---

## Encryption

Field-level encryption using AES-GCM via the Web Crypto API. Configure it once
on the model (`fieldEncryption`, a `FieldEncryptionConfig`) and endpoints
encrypt the listed fields before **every** write and decrypt them after **every**
returning read automatically — the same lifecycle position across the whole
verb surface: create, update, upsert, clone, import, bulk-patch and all batch
writes (batch-create/update/upsert) encrypt before the adapter persist; read,
list, search, export, restore and all batch reads (batch-delete/restore)
decrypt before the response. For lower-level control, call
`encryptFields` / `decryptFields` yourself in lifecycle hooks.

> **Storage note (SQL adapters):** an encrypted value is a small
> `{ ct, iv, v }` envelope object, not a string. On SQL backends the encrypted
> column must be able to hold that object — a JSON column (Drizzle
> `text(name, { mode: 'json' })` / Prisma `Json`), not a plain `text`/`String`
> column (which rejects the object bind). The memory adapter stores it as-is.
>
> **Aggregate is exempt by design:** `aggregate` does not decrypt. Encryption is
> non-deterministic (a fresh IV per write), so grouping or MIN/MAX on an
> encrypted field is not meaningful and numeric aggregations never expose the
> plaintext; group keys stay as ciphertext, which is also the safer default.
>
> **Audit, version-history and events read plaintext:** the same
> decrypt-on-return position covers the record snapshots that feed downstream
> pipelines. Audit logs record the **plaintext** of encrypted fields for every
> verb (create/update/delete/upsert and the batch verbs), so `previousRecord` /
> `record` / `changes` are meaningful — use the existing `audit` toggles
> (`storeRecord` / `storePreviousRecord` / `trackChanges`) to opt out.
> `subscribe`/event payloads carry plaintext in `data` and `previousData` for the
> same reason. The version-history read endpoints (`versionHistory`,
> `versionRead`) decrypt each snapshot's `data` on return, and `versionCompare`
> decrypts **both** sides before diffing — so two versions that share the same
> plaintext but were re-encrypted with different IVs show **no** change for that
> field. Snapshots stay **ciphertext at rest**: `versionRollback` writes the
> stored ciphertext snapshot back verbatim (it is never re-encrypted, which would
> corrupt it), and the rolled-back row decrypts to the historical plaintext on
> the next read.

```typescript
import {
  decryptFields,
  encryptFields,
  StaticKeyProvider,
} from 'hono-crud/encryption';
import type { HookContext } from 'hono-crud';

// 256-bit key, base64-encoded — load from your secret store (e.g. `env()`
// from 'hono/adapter'); `StaticKeyProvider.generateKey()` makes one for dev.
declare const ENCRYPTION_KEY_BASE64: string;

const keyProvider = new StaticKeyProvider(ENCRYPTION_KEY_BASE64);

// Model-level config: encrypt/decrypt happens automatically in endpoints.
// The listed fields are checked against the schema's keys at compile time.
const SecureUserSchema = UserSchema.extend({
  ssn: z.string(),
  creditCard: z.string(),
});

const UserModel = defineModel({
  tableName: 'users',
  schema: SecureUserSchema,
  primaryKeys: ['id'],
  fieldEncryption: {
    fields: ['ssn', 'creditCard'],
    keyProvider,
  },
});

// Lower-level alternative: encrypt/decrypt yourself in hooks
class UserCreate extends MemoryCreateEndpoint {
  _meta = userMeta;

  override async before(data: Record<string, unknown>, hookCtx: HookContext) {
    return encryptFields(data, ['ssn', 'creditCard'], keyProvider);
  }
}

class UserRead extends MemoryReadEndpoint {
  _meta = userMeta;

  override async after(record: Record<string, unknown>) {
    return decryptFields(record, ['ssn', 'creditCard'], keyProvider);
  }
}
```

---

## Idempotency

Prevent duplicate operations via idempotency keys.

```typescript
import {
  createIdempotencyMiddleware,
  MemoryIdempotencyStorage,
} from '@hono-crud/idempotency';
import { createStorageMiddleware } from 'hono-crud/storage';

// Wire storage (recommended: per-request injection, edge-safe)
app.use('*', createStorageMiddleware({
  idempotencyStorage: new MemoryIdempotencyStorage(),
}));

// Apply to mutation endpoints
app.use('/api/*', createIdempotencyMiddleware({
  headerName: 'Idempotency-Key',  // default
  ttlSeconds: 86400,               // 24 hours (default)
}));
```

Clients include `Idempotency-Key: <unique-key>` in the request header. If the same key is seen again within the TTL, the cached response is returned.

For production use `RedisIdempotencyStorage` (Upstash works on edge runtimes) —
`MemoryIdempotencyStorage` is per-isolate, so it cannot guarantee replay
protection across instances. There is deliberately no Cloudflare KV backend:
KV lacks compare-and-swap, so the in-flight lock cannot be made atomic (see the
[package README](../packages/idempotency/README.md)).

### Global Storage (long-lived servers)

On a long-lived Node/Bun server you can set a module-global storage once
instead. Resolution priority is explicit `config.storage` > context > global:

```typescript
import { setIdempotencyStorage, MemoryIdempotencyStorage } from '@hono-crud/idempotency';

setIdempotencyStorage(new MemoryIdempotencyStorage());
```

### Accessors

- `getIdempotencyStorage()` returns the explicitly-configured storage or
  `null` (it no longer throws). Use it when an unconfigured store is an
  acceptable, handled case.
- `getIdempotencyStorageRequired()` throws when no storage is configured — this
  is the old throwing behavior of `getIdempotencyStorage()`.
- `resolveIdempotencyStorage(ctx, explicit?)` applies the
  explicit &gt; context &gt; global priority chain and never creates a default.

---

## Multi-Tenancy

Isolate data by tenant using header, path, query, or JWT extraction.

```typescript
import { multiTenant } from 'hono-crud/multi-tenant';

// Extract tenant from header (default)
app.use('/api/*', multiTenant({
  source: 'header',
  headerName: 'X-Tenant-ID',  // default
  required: true,               // 400 TENANT_REQUIRED if missing
}));

// Extract from JWT claims
app.use('/api/*', multiTenant({
  source: 'jwt',
  jwtClaim: 'tenantId',
}));

// Extract from path
app.use('/api/:tenantId/*', multiTenant({
  source: 'path',
  pathParam: 'tenantId',
}));

// Custom extraction
app.use('/api/*', multiTenant({
  source: 'custom',
  extractor: (ctx) => ctx.req.header('X-Org-ID'),
}));
```

**Error codes:** denials use the canonical error envelope. A missing tenant ID
with `required: true` (the default) throws 400 `TENANT_REQUIRED` (message
configurable via `errorMessage`); a tenant rejected by your `validate()`
function throws 400 `INVALID_TENANT` (message configurable via
`invalidMessage`). Pass `onMissing` to return a fully custom `Response`
instead, or `required: false` to continue without a tenant.

**Model-level config:**

Multi-tenancy is a two-stage pipeline. Stage 1 is the `multiTenant()`
middleware above: it extracts the tenant ID from the request (header, path,
query, JWT, or custom), enforces `required`/`validate`, and publishes the
value to a context variable (`contextKey`, default `'tenantId'`). Stage 2 is
the model-level config: with `source: 'context'` (the default) the data layer
reads exactly what the middleware published, then filters every query by
`field` and injects it on create.

```typescript
// `field` must be a real column: checked against the schema's keys.
const TenantUserSchema = UserSchema.extend({ tenantId: z.string() });

const UserModel = defineModel({
  tableName: 'users',
  schema: TenantUserSchema,
  primaryKeys: ['id'],
  multiTenant: {
    field: 'tenantId',        // column that stores the tenant ID (default 'tenantId')
    source: 'context',        // 'context' (default) | 'header' | 'path' | 'custom'
    contextKey: 'tenantId',   // context var the data layer READS (middleware WRITES it)
    headerName: 'X-Tenant-ID',// used when source is 'header'
    pathParam: 'tenantId',    // used when source is 'path'
    // getTenantId: (ctx) => ..., // custom extractor when source is 'custom'
    required: true,           // false = silently return no results when missing
    errorMessage: 'Tenant ID is required',
  },
});
```

---

## Health Checks

Liveness and readiness endpoints.

```typescript
import { createHealthRoutes } from 'hono-crud/health';

// your own connections
declare const db: { execute(sql: string): Promise<unknown> };
declare const redis: { ping(): Promise<string> };

app.route('/', createHealthRoutes({
  version: '1.0.0',
  path: '/health',       // Liveness (always 200)
  readyPath: '/ready',   // Readiness (runs checks)
  checks: [
    {
      name: 'database',
      check: async () => { await db.execute('SELECT 1'); },
      critical: true,    // Failure = 503 (default)
    },
    {
      name: 'cache',
      check: async () => { await redis.ping(); },
      critical: false,   // Failure = degraded, not unhealthy
      timeoutMs: 3000,   // Per-check timeout
    },
  ],
}));
```

**Response:**
```json
{
  "status": "healthy",
  "checks": [
    { "name": "database", "healthy": true, "latency": 12 },
    { "name": "cache", "healthy": true, "latency": 3 }
  ],
  "latency": 15,
  "version": "1.0.0",
  "timestamp": "2025-01-15T10:30:00.000Z"
}
```

---

## Error Handling

### Built-in Exceptions

```typescript
import {
  ApiException,
  NotFoundException,
  ConflictException,
  UnauthorizedException,
  ForbiddenException,
  InputValidationException,
} from 'hono-crud';

// your own lookup
declare function findByEmail(email: unknown): Promise<Record<string, unknown> | null>;

// Throw in endpoint hooks
class UserCreate extends MemoryCreateEndpoint {
  _meta = userMeta;

  override async before(data: Record<string, unknown>) {
    const existing = await findByEmail(data.email);
    if (existing) {
      throw new ConflictException('Email already in use');
    }
    return data;
  }
}
```

### Custom Error Handler

```typescript
import { createErrorHandler } from 'hono-crud';

const errorHandler = createErrorHandler({
  defaultErrorCode: 'INTERNAL_ERROR', // code for unmapped errors (default)
  defaultErrorMessage: 'An internal error occurred', // message for unmapped errors (default)
  includeStackTrace: false, // dev-only escape hatch — never enable in production
});

app.onError(errorHandler);
```

Unmapped errors become a 500 with `defaultErrorCode` / `defaultErrorMessage`. Raw
`ZodError`s are always mapped to 400 `VALIDATION_ERROR` by the built-in
`zodErrorMapper` — you don't need to pass it. Thrown `ApiException`s serialize to
the canonical envelope even without this handler; wiring it is what extends the
uniform shape to everything else and adds `requestId` enrichment.

### Exception Types

| Exception | Status | Code | Use Case |
|-----------|--------|------|----------|
| `ApiException` | configurable | configurable (default `INTERNAL_ERROR`) | Base exception class |
| `NotFoundException` | 404 | `NOT_FOUND` | Resource not found |
| `ConflictException` | 409 | `CONFLICT` | Duplicate resource |
| `UnauthorizedException` | 401 | `UNAUTHORIZED` | Authentication required |
| `ForbiddenException` | 403 | `FORBIDDEN` | Insufficient permissions (including write-policy denials) |
| `InputValidationException` | 400 | `VALIDATION_ERROR` | Zod schema validation failures |
| `AggregationException` | 400 | `AGGREGATION_ERROR` | Aggregation allow-list / limit denials |
| `CacheException` | 500 | `CACHE_ERROR` | Cache operation failure |
| `ConfigurationException` | 500 | `CONFIGURATION_ERROR` | Invalid configuration |
| `RateLimitExceededException` (from `@hono-crud/rate-limit`) | 429 | `RATE_LIMIT_EXCEEDED` | Rate limit exceeded |

### Stable Error Codes

Some failures are emitted as plain `ApiException`s (or sanctioned short-circuit
responses) with stable codes rather than dedicated classes:

| Code | Status | When |
|------|--------|------|
| `TENANT_REQUIRED` | 400 | Multi-tenancy: required tenant ID is missing |
| `INVALID_TENANT` | 400 | Multi-tenancy: the configured `validate()` rejected the tenant |
| `INVALID_QUERY` | 400 | Search: query shorter than `minQueryLength` |
| `EMPTY_BODY` | 400 | Bulk patch: empty request body |
| `BULK_TOO_LARGE` | 400 | Bulk patch: matched records exceed `maxBulkSize` |
| `CONFIRMATION_REQUIRED` | 400 | Bulk patch: matched records ≥ `confirmThreshold` without the `X-Confirm-Bulk: true` header |
| `EVENT_EMITTER_NOT_CONFIGURED` | 500 | SSE subscribe: no event emitter configured |
| `TOO_MANY_CONNECTIONS` | 503 | SSE subscribe: max concurrent connections reached |
| `HTTP_ERROR` | varies | Third-party or Hono-internal `HTTPException`s (e.g. malformed JSON bodies) flattened by `createErrorHandler` — no library code path produces it |

---

## Filtering

List endpoints support advanced filtering operators.

### Simple Filters

```typescript
class UserList extends MemoryListEndpoint {
  _meta = userMeta;
  filterFields = ['role', 'status']; // Equality filters
}

// GET /users?role=admin&status=active
```

### Advanced Filters

```typescript
class UserList extends MemoryListEndpoint {
  _meta = userMeta;
  filterConfig = {
    age: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'between', 'null'] as const,
    name: ['eq', 'like', 'ilike'] as const,
    email: ['eq', 'like', 'ilike'] as const,
  };
}
```

**Query syntax:**
```
GET /users?age[gte]=18
GET /users?age[between]=18,30
GET /users?name[ilike]=alice
GET /users?role[in]=admin,user
GET /users?age[null]=true
```

### Filter Operators

| Operator | Description | Example |
|----------|-------------|---------|
| `eq` | Equal (default) | `?role=admin` or `?role[eq]=admin` |
| `ne` | Not equal | `?status[ne]=inactive` |
| `gt` | Greater than | `?age[gt]=18` |
| `gte` | Greater than or equal | `?age[gte]=18` |
| `lt` | Less than | `?age[lt]=65` |
| `lte` | Less than or equal | `?age[lte]=65` |
| `like` | Substring match (case behavior follows the DB collation; case-sensitive in memory) | `?name[like]=alice` |
| `ilike` | Substring match (always case-insensitive) | `?name[ilike]=alice` |
| `in` | In list | `?role[in]=admin,user` |
| `nin` | Not in list | `?role[nin]=admin,user` |
| `between` | Between two values | `?age[between]=18,30` |
| `null` | Is null / is not null | `?age[null]=true` |

`like`/`ilike` values are literal needles: `%` is stripped and `_` is inert —
they are never live SQL wildcards.

Other filter values are checked against the model field's type before they
reach the database: numbers, booleans, and dates are converted, and a string
`z.enum` / `z.literal` field only accepts its members (`in`, `nin`, and
`between` check every item). A value that doesn't fit, such as
`?status=publised` for `z.enum(['draft', 'published'])`, returns
`400 VALIDATION_ERROR` instead of an empty page.

The OpenAPI document types the params the same way: the single-value params
(`?status=` and `?status[ne]=`, plus `gt`, `gte`, `lt`, and `lte`) list the
enum members (so a generated client types them as the union), while `in`,
`nin`, `between`, `like`, `ilike`, and `null` params stay strings. On a
model with `resolveSchema` every filter param stays a string, since the
validator and a per-tenant document see different schemas.

---

## Sorting & Pagination

```typescript
class UserList extends MemoryListEndpoint {
  _meta = userMeta;
  sortFields = ['name', 'createdAt', 'age'];
  defaultSort = { field: 'createdAt', order: 'desc' as const };
  defaultPerPage = 20;
  maxPerPage = 100;
}
```

**Query:**
```
GET /users?sort=name&order=asc
GET /users?page=2&per_page=50
```

`page` and `per_page` are integers from 1, and `per_page` is capped at
`maxPerPage`. The OpenAPI document states both with their defaults (`page`
defaults to 1, `per_page` to `defaultPerPage`, capped at `maxPerPage`), so a
generated client reads the page size and ceiling instead of restating them.
The same schema validates the request: `?per_page=500` against a ceiling of
100, `?page=0` or `?per_page=abc` answer 400 `VALIDATION_ERROR` rather than
being clamped. An empty value (`?per_page=`) reads as 0 and is refused too, so
omit a param rather than sending it blank.
Export reads every record up to `maxExportRecords` and takes no paging params.

`sort` and `order` carry their defaults in the document too: `order` defaults
to `defaultSort.order` (else `asc`), and `sort` to `defaultSort.field` when that
field is one of `sortFields`.

Rows that tie on the sort field are ordered by the primary key in the same
direction (`ORDER BY name ASC, id ASC`), so a page walk never repeats or skips
a row, and `order=desc` returns the exact reverse of `order=asc`. Without a
`sort` or `defaultSort`, the SQL adapters return rows in the database's natural
order, which is not guaranteed to stay the same from one page to the next. Set
`defaultSort` on paged lists.

**Response includes pagination metadata** (nested under `result_info`; with
cursor pagination it carries `next_cursor`/`prev_cursor` instead of page
counts, see [Cursor pagination](#cursor-pagination)):
```json
{
  "success": true,
  "result": [...],
  "result_info": {
    "page": 2,
    "per_page": 50,
    "total_count": 150,
    "total_pages": 3,
    "has_next_page": true,
    "has_prev_page": true
  }
}
```

### Cursor pagination

Offset pages get slower and can shift when rows are inserted mid-walk. Keyset
(cursor) pagination avoids both: enable it on a list endpoint and pass
`?limit=` (first page) or `?cursor=` (any later page). Memory, Drizzle and
Prisma list endpoints support it.

```typescript
class UserFeed extends MemoryListEndpoint {
  _meta = userMeta;
  protected override cursorPaginationEnabled = true;
  // Defaults to 'id'. A non-unique field is fine: the primary key breaks ties.
  protected override cursorField = 'createdAt';
}

registerCrud(app, '/feed', { list: UserFeed });
```

With the config API the same switch is
`list: { pagination: { cursor: { enabled: true, field: 'createdAt' } } }`.

```
GET /feed?limit=20                       → first page
GET /feed?limit=20&cursor=<next_cursor>  → the page after
GET /feed?limit=20&cursor=<prev_cursor>  → the page before
```

```json
{
  "success": true,
  "result": [...],
  "result_info": {
    "page": 0,
    "per_page": 20,
    "total_count": 135,
    "has_next_page": true,
    "has_prev_page": true,
    "next_cursor": "c2.eyJkIjoibiIs...",
    "prev_cursor": "c2.eyJkIjoicCIs..."
  }
}
```

- Cursors are opaque, URL-safe tokens: send them back as they are (URL-encode
  them, since older cursors are plain base64 and may contain `+`, `/`, `=`).
  `next_cursor` is present only while rows follow the page and `prev_cursor`
  only while rows precede it; both pages come back in ascending order.
- During a cursor walk the order is always the cursor field ascending, then
  the primary key (`ORDER BY createdAt, id`); `sort`/`order` are ignored.
  `total_count` counts every matching row; there is no `total_pages`.
- The walk tolerates a deleted boundary row, and an invalid cursor restarts
  from the first page. The cursor field must be non-null and support range
  comparison (`>`/`<`); Prisma rejects range filters on enum columns, so use
  a scalar column there.
- `?page`/`?per_page` requests on the same endpoint stay offset-paginated.
- Compatibility: when the cursor field is the only primary key (the default
  `id`), `next_cursor` keeps the format of earlier releases
  (`encodeCursor(id)`), and cursors minted by earlier releases still work.

From the [typed client](./typed-client.md), both cursors are on `result_info`
and either one goes back as `query.cursor`.

---

## API Versioning

Negotiate the API version per request and transform responses per version.
Registration order matters: `apiVersion()` first, then `apiVersionedResponse()`,
then your route handlers — `apiVersionedResponse()` wraps handlers via
`await next()`, and middleware registered after a response-producing handler
never runs.

```typescript
import { apiVersion, apiVersionedResponse, getApiVersion, getApiVersionConfig } from 'hono-crud/api-version';

declare const userData: Record<string, unknown>; // your record

app.use('/api/*', apiVersion({
  versions: [
    { version: '1', responseTransformer: (data) => ({ id: data.id, name: data.name }) },
    { version: '2' },
  ],
  defaultVersion: '2',        // falls back to the first entry when omitted
  strategy: 'header',         // 'url' | 'header' | 'query' (default 'header')
  headerName: 'Accept-Version', // default
  queryParam: 'version',      // for strategy 'query' (default)
  urlPattern: '/v{version}',  // for strategy 'url' (default)
  extractVersion: undefined,  // custom extractor (overrides strategy)
  addHeaders: true,           // adds version response headers (default)
}));

// Rewrites response JSON through the active version's responseTransformer.
app.use('/api/*', apiVersionedResponse());

app.get('/api/users/:id', (c) => {
  const version = getApiVersion(c);          // e.g. '1'
  const config = getApiVersionConfig(c);     // the matched ApiVersionConfig entry
  return c.json(userData);                   // transformed on the way out for v1 clients
});
```

Each entry in `versions` is an `ApiVersionConfig` (`version`, optional
`middleware`, `requestTransformer`, `responseTransformer`, `deprecated`,
`sunset`).

---

## Serialization Profiles

Transform response data based on context (e.g., public vs admin views).

```typescript
import { applyProfile, type SerializationProfile } from 'hono-crud/serialization';
import { hasRole } from 'hono-crud/auth';

const publicProfile: SerializationProfile = {
  name: 'public',
  include: ['id', 'name', 'avatar'],
  exclude: ['email', 'role', 'createdAt'],
};

const adminProfile: SerializationProfile = {
  name: 'admin',
  include: ['id', 'name', 'email', 'role', 'createdAt'],
};

// Apply in endpoint
class UserRead extends MemoryReadEndpoint {
  _meta = userMeta;

  override async after(record: Record<string, unknown>) {
    const profile = hasRole(this.getContext(), 'admin') ? adminProfile : publicProfile;
    return applyProfile(record, profile);
  }
}
```
