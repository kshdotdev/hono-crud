import {
  PrismaAggregateEndpoint,
  PrismaBatchCreateEndpoint,
  PrismaBatchDeleteEndpoint,
  PrismaBatchRestoreEndpoint,
  PrismaBatchUpdateEndpoint,
  PrismaCloneEndpoint,
  PrismaCreateEndpoint,
  PrismaDeleteEndpoint,
  PrismaListEndpoint,
  PrismaReadEndpoint,
  PrismaRestoreEndpoint,
  PrismaSearchEndpoint,
  PrismaUpdateEndpoint,
  PrismaUpsertEndpoint,
  PrismaVersionRollbackEndpoint,
} from '@hono-crud/prisma';
import {
  type PrismaClient as PrismaClientShape,
  getModelName,
  getPrismaModel,
  resolvePrismaDelegateName,
} from '@hono-crud/prisma/helpers';
import { Hono } from 'hono';
import {
  type AggregateOptions,
  type AggregateResult,
  defineModel,
  fromHono,
  registerCrud,
} from 'hono-crud';
import {
  MemoryVersioningStorage,
  createVersionManager,
  setVersioningStorage,
} from 'hono-crud/versioning';
/**
 * Tests for Prisma ORM adapter.
 * Uses a mock Prisma client for testing without requiring a real database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { withTickingClock } from './ticking-clock';

// ============================================================================
// Mock Prisma Client
// ============================================================================

interface MockRecord {
  id: string;
  name: string;
  email: string;
  role: string;
  deletedAt?: string | null;
  [key: string]: unknown;
}

interface MockPost {
  id: string;
  title: string;
  content?: string | null;
  authorId?: string | null;
  views: number;
  [key: string]: unknown;
}

// In-memory storage for mocking
let userStorage: MockRecord[] = [];
let postStorage: MockPost[] = [];

function clearMockStorage() {
  userStorage = [];
  postStorage = [];
}

// Predicate per Prisma field-operator: returns true when the condition HOLDS for
// `fieldVal`. `mode` is a modifier on `contains` (already case-folded) so it is a
// no-op. Any operator key NOT in this map is unknown — the adapter must never
// emit one — and is treated as a non-match so a leak is observable.
const FIELD_OP_PREDICATES: Record<string, (fieldVal: unknown, opVal: unknown) => boolean> = {
  not: (fieldVal, opVal) =>
    opVal === null ? fieldVal !== null && fieldVal !== undefined : fieldVal !== opVal,
  in: (fieldVal, opVal) => (opVal as unknown[]).includes(fieldVal),
  notIn: (fieldVal, opVal) => !(opVal as unknown[]).includes(fieldVal),
  gt: (fieldVal, opVal) => (fieldVal as number) > (opVal as number),
  gte: (fieldVal, opVal) => (fieldVal as number) >= (opVal as number),
  lt: (fieldVal, opVal) => (fieldVal as number) < (opVal as number),
  lte: (fieldVal, opVal) => (fieldVal as number) <= (opVal as number),
  equals: (fieldVal, opVal) => fieldVal === opVal,
  contains: (fieldVal, opVal) =>
    String(fieldVal ?? '')
      .toLowerCase()
      .includes(String(opVal).toLowerCase()),
  mode: () => true,
};

// Evaluate a single Prisma field-condition object (e.g. { gte: 100, lte: 200 })
// against a record value. Models real Prisma semantics where every operator key
// present must hold (an empty object matches everything).
function matchesFieldCondition(fieldVal: unknown, cond: Record<string, unknown>): boolean {
  return Object.entries(cond).every(([op, opVal]) => {
    const predicate = FIELD_OP_PREDICATES[op];
    return predicate ? predicate(fieldVal, opVal) : false;
  });
}

function matchesWhere(record: MockRecord, where: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(where)) {
    if (key === 'AND') {
      const andConditions = value as Record<string, unknown>[];
      if (!andConditions.every((cond) => matchesWhere(record, cond))) return false;
    } else if (key === 'OR') {
      const orConditions = value as Record<string, unknown>[];
      const matches = orConditions.some((cond) => {
        for (const [ck, cv] of Object.entries(cond)) {
          if (typeof cv === 'object' && cv !== null && 'contains' in cv) {
            const searchVal = (cv as { contains: string }).contains.toLowerCase();
            const fieldVal = String(record[ck] || '').toLowerCase();
            if (fieldVal.includes(searchVal)) return true;
          }
        }
        return false;
      });
      if (!matches) return false;
    } else if (value === null) {
      // value === null means we want records where field IS NULL
      if (record[key] !== null && record[key] !== undefined) return false;
    } else if (typeof value === 'object' && value !== null) {
      if (!matchesFieldCondition(record[key], value as Record<string, unknown>)) return false;
    } else if (record[key] !== value) {
      return false;
    }
  }
  return true;
}

function createMockModel(storage: unknown[], tableName: string) {
  return {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      const record = { ...data } as MockRecord;
      (storage as MockRecord[]).push(record);
      return record;
    }),

    createMany: vi.fn(
      async ({
        data,
        skipDuplicates,
      }: { data: Record<string, unknown>[]; skipDuplicates?: boolean }) => {
        const records = data.map((d) => ({ ...d })) as MockRecord[];
        (storage as MockRecord[]).push(...records);
        return { count: records.length };
      },
    ),

    findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const key = Object.keys(where)[0];
      return (storage as MockRecord[]).find((r) => r[key] === where[key]) || null;
    }),

    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      return (storage as MockRecord[]).find((r) => matchesWhere(r, where)) || null;
    }),

    findMany: vi.fn(
      async (args?: {
        where?: Record<string, unknown>;
        orderBy?: Record<string, string> | Array<Record<string, string>>;
        skip?: number;
        take?: number;
      }) => {
        let results = [...(storage as MockRecord[])];

        if (args?.where) {
          results = results.filter((r) => matchesWhere(r, args.where!));
        }

        if (args?.orderBy) {
          // Prisma accepts one `{ field: direction }` or an array of them
          // (compared in sequence, later entries breaking ties).
          const clauses = (Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy]).map(
            (clause) => Object.entries(clause)[0],
          );
          const compareBy = (a: MockRecord, b: MockRecord, [field, direction]: string[]) => {
            if (a[field] === b[field]) return 0;
            const comparison = (a[field] as string) > (b[field] as string) ? 1 : -1;
            return direction === 'desc' ? -comparison : comparison;
          };
          results.sort((a, b) =>
            clauses.reduce((order, clause) => order || compareBy(a, b, clause), 0),
          );
        }

        if (args?.skip) {
          results = results.slice(args.skip);
        }

        if (args?.take) {
          results = results.slice(0, args.take);
        }

        return results;
      },
    ),

    update: vi.fn(
      async ({
        where,
        data,
      }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const key = Object.keys(where)[0];
        const index = (storage as MockRecord[]).findIndex((r) => r[key] === where[key]);
        if (index === -1) return null;
        (storage as MockRecord[])[index] = { ...(storage as MockRecord[])[index], ...data };
        return (storage as MockRecord[])[index];
      },
    ),

    updateMany: vi.fn(
      async ({
        where,
        data,
      }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (let i = 0; i < (storage as MockRecord[]).length; i++) {
          const record = (storage as MockRecord[])[i];
          let matches = true;
          for (const [key, value] of Object.entries(where)) {
            if (record[key] !== value) {
              matches = false;
              break;
            }
          }
          if (matches) {
            (storage as MockRecord[])[i] = { ...record, ...data };
            count++;
          }
        }
        return { count };
      },
    ),

    delete: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const key = Object.keys(where)[0];
      const index = (storage as MockRecord[]).findIndex((r) => r[key] === where[key]);
      if (index === -1) return null;
      const deleted = (storage as MockRecord[]).splice(index, 1)[0];
      return deleted;
    }),

    deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const key = Object.keys(where)[0];
      const initialLength = storage.length;
      const filtered = (storage as MockRecord[]).filter((r) => r[key] !== where[key]);
      storage.length = 0;
      (storage as MockRecord[]).push(...filtered);
      return { count: initialLength - storage.length };
    }),

    count: vi.fn(async (args?: { where?: Record<string, unknown> }) => {
      if (!args?.where) return storage.length;
      return (storage as MockRecord[]).filter((r) => matchesWhere(r, args.where!)).length;
    }),

    upsert: vi.fn(
      async ({
        where,
        create,
        update,
      }: {
        where: Record<string, unknown>;
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const key = Object.keys(where)[0];
        const existing = (storage as MockRecord[]).find((r) => r[key] === where[key]);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const newRecord = { ...create } as MockRecord;
        (storage as MockRecord[]).push(newRecord);
        return newRecord;
      },
    ),
  };
}

function createMockPrismaClient() {
  const userModel = createMockModel(userStorage, 'users');
  const postModel = createMockModel(postStorage, 'posts');

  return {
    user: userModel,
    post: postModel,
    $transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => {
      return fn({
        user: userModel,
        post: postModel,
      });
    }),
  } as unknown as PrismaClient;
}

// Type for Prisma client
type PrismaClient = {
  user: ReturnType<typeof createMockModel>;
  post: ReturnType<typeof createMockModel>;
  $transaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>;
  [key: string]: unknown;
};

let mockPrisma: PrismaClient;

// ============================================================================
// Zod Schemas
// ============================================================================

const UserSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  email: z.email(),
  role: z.enum(['admin', 'user']).default('user'),
  deletedAt: z.string().nullable().optional(),
});

const PostSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1),
  content: z.string().nullable().optional(),
  authorId: z.uuid().nullable().optional(),
  views: z.number().default(0),
});

// ============================================================================
// Models
// ============================================================================

const UserModel = defineModel({
  tableName: 'users',
  schema: UserSchema,
  primaryKeys: ['id'],
  softDelete: { field: 'deletedAt' },
  relations: {
    posts: {
      type: 'hasMany',
      model: 'posts',
      foreignKey: 'authorId',
    },
  },
});

const PostModel = defineModel({
  tableName: 'posts',
  schema: PostSchema,
  primaryKeys: ['id'],
  relations: {
    author: {
      type: 'belongsTo',
      model: 'users',
      foreignKey: 'authorId',
      localKey: 'id',
    },
  },
});

const VersionedUserModel = defineModel({
  tableName: 'users',
  schema: UserSchema.extend({ version: z.number().default(1) }),
  primaryKeys: ['id'],
  versioning: { field: 'version' },
});

// Library-managed timestamps (`Model.timestamps`), as epoch-ms number columns.
const StampedUserModel = defineModel({
  tableName: 'users',
  schema: UserSchema.extend({
    createdAt: z.number().optional(),
    updatedAt: z.number().optional(),
  }),
  primaryKeys: ['id'],
  timestamps: true,
});

// ============================================================================
// Endpoint Classes
// ============================================================================

class UserCreate extends PrismaCreateEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
}

class UserRead extends PrismaReadEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
}

class UserUpdate extends PrismaUpdateEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
}

class UserDelete extends PrismaDeleteEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
}

class UserList extends PrismaListEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
  filterFields = ['role'];
  searchFields = ['name', 'email'];
}

class UserRestore extends PrismaRestoreEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
}

class UserUpsert extends PrismaUpsertEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
  upsertKeys = ['email'];
}

class UserBatchCreate extends PrismaBatchCreateEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
}

class StampedUserCreate extends PrismaCreateEndpoint {
  _meta = { model: StampedUserModel };
  get prisma() {
    return mockPrisma;
  }
}

class StampedUserBatchCreate extends PrismaBatchCreateEndpoint {
  _meta = { model: StampedUserModel };
  get prisma() {
    return mockPrisma;
  }
}

class UserBatchUpdate extends PrismaBatchUpdateEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
}

class UserBatchDelete extends PrismaBatchDeleteEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
}

class UserBatchRestore extends PrismaBatchRestoreEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
}

class UserSearch extends PrismaSearchEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
  searchFields = ['name', 'email'];
  fieldWeights = { name: 2.0, email: 1.0 };
}

class UserClone extends PrismaCloneEndpoint {
  _meta = { model: UserModel };
  get prisma() {
    return mockPrisma;
  }
}

class UserVersionRollback extends PrismaVersionRollbackEndpoint {
  _meta = { model: VersionedUserModel };
  get prisma() {
    return mockPrisma;
  }
}

class PostCreate extends PrismaCreateEndpoint {
  _meta = { model: PostModel };
  get prisma() {
    return mockPrisma;
  }
}

class PostList extends PrismaListEndpoint {
  _meta = { model: PostModel };
  get prisma() {
    return mockPrisma;
  }
}

// Allows range filters on `views` so two operators land on the SAME field,
// exercising the per-field merge in buildPrismaWhere.
class PostListRanged extends PrismaListEndpoint {
  _meta = { model: PostModel };
  get prisma() {
    return mockPrisma;
  }
  filterConfig = { views: ['gte' as const, 'lte' as const] };
}

class PostAggregate extends PrismaAggregateEndpoint {
  _meta = { model: PostModel };
  get prisma() {
    return mockPrisma;
  }

  aggregateConfig = {
    sumFields: ['views'],
    avgFields: ['views'],
    minMaxFields: ['views'],
    countDistinctFields: ['authorId'],
    groupByFields: ['authorId'],
  };
}

// Operator-syntax aggregate filters ({ field: { op: value } }) cannot be
// produced from a flat query string, so this endpoint injects them directly to
// exercise the aggregate filter -> Prisma where conversion path.
let injectedAggregateFilters: AggregateOptions['filters'];

class PostAggregateFiltered extends PrismaAggregateEndpoint {
  _meta = { model: PostModel };
  get prisma() {
    return mockPrisma;
  }

  // The mock Prisma model has no `aggregate`/`groupBy` methods, so native
  // aggregation throws and the endpoint falls back to findMany({ where }) +
  // in-memory computation — which means the built where clause is actually
  // evaluated by the mock's matchesWhere.
  aggregateConfig = {
    sumFields: ['views'],
    avgFields: ['views'],
    minMaxFields: ['views'],
  };

  protected async getAggregateOptions(): Promise<AggregateOptions> {
    const base = await super.getAggregateOptions();
    return { ...base, filters: injectedAggregateFilters };
  }
}

// ============================================================================
// App Setup
// ============================================================================

function createApp() {
  const app = new Hono();

  app.onError((err, c) => {
    // Handle ApiException (NotFoundException, etc.) which extend HTTPException
    if ('code' in err && 'status' in err) {
      const apiErr = err as { code: string; message: string; status: number };
      return c.json(
        { success: false, error: { code: apiErr.code, message: apiErr.message } },
        apiErr.status,
      );
    }
    // Handle generic HTTPException
    if ('status' in err) {
      const status = (err as { status: number }).status;
      return c.json({ success: false, error: { code: 'ERROR', message: err.message } }, status);
    }
    return c.json({ success: false, error: { message: err.message } }, 400);
  });

  // Helper to set context and call handle
  const withContext = <
    T extends { setContext: (c: unknown) => void; handle: () => Promise<Response> },
  >(
    EndpointClass: new () => T,
  ) => {
    return async (c: unknown) => {
      const endpoint = new EndpointClass();
      endpoint.setContext(c);
      return endpoint.handle();
    };
  };

  // User endpoints - order matters for route matching
  // Static routes before parameterized routes
  app.post('/users', withContext(UserCreate));
  app.get('/users', withContext(UserList));
  app.get('/users/search', withContext(UserSearch));
  app.put('/users/upsert', withContext(UserUpsert));
  app.post('/users/batch', withContext(UserBatchCreate));
  app.post('/stamped-users/batch', withContext(StampedUserBatchCreate));
  app.post('/stamped-users', withContext(StampedUserCreate));
  app.patch('/users/batch', withContext(UserBatchUpdate));
  app.post('/users/batch-delete', withContext(UserBatchDelete));
  app.post('/users/batch-restore', withContext(UserBatchRestore));
  // Parameterized routes after static routes
  app.get('/users/:id', withContext(UserRead));
  app.patch('/users/:id', withContext(UserUpdate));
  app.delete('/users/:id', withContext(UserDelete));
  app.post('/users/:id/restore', withContext(UserRestore));
  app.post('/users/:id/clone', withContext(UserClone));
  app.post('/users/:id/versions/:version/rollback', withContext(UserVersionRollback));

  // Post endpoints
  app.get('/posts/aggregate', withContext(PostAggregate));
  app.get('/posts/aggregate-filtered', withContext(PostAggregateFiltered));
  app.post('/posts', withContext(PostCreate));
  app.get('/posts', withContext(PostList));
  app.get('/posts-ranged', withContext(PostListRanged));

  return app;
}

// ============================================================================
// Tests
// ============================================================================

describe('Prisma Adapter', () => {
  let app: Hono;

  beforeEach(() => {
    clearMockStorage();
    mockPrisma = createMockPrismaClient();
    app = createApp();
  });

  describe('CRUD Operations', () => {
    it('should create a user', async () => {
      const response = await app.request('/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'John Doe',
          email: 'john@example.com',
          role: 'admin',
        }),
      });

      expect(response.status).toBe(201);
      const result = (await response.json()) as { success: boolean; result: MockRecord };
      expect(result.success).toBe(true);
      expect(result.result.name).toBe('John Doe');
      expect(result.result.email).toBe('john@example.com');
      expect(result.result.role).toBe('admin');
      expect(result.result.id).toBeDefined();
    });

    it('should read a user', async () => {
      // Create user first
      const userId = crypto.randomUUID();
      userStorage.push({
        id: userId,
        name: 'Jane Doe',
        email: 'jane@example.com',
        role: 'user',
      });

      const response = await app.request(`/users/${userId}`);
      expect(response.status).toBe(200);

      const result = (await response.json()) as { success: boolean; result: MockRecord };
      expect(result.success).toBe(true);
      expect(result.result.name).toBe('Jane Doe');
    });

    it('should return 404 for non-existent user', async () => {
      const response = await app.request('/users/non-existent-id');
      expect(response.status).toBe(404);

      const result = (await response.json()) as { success: boolean; error: { code: string } };
      expect(result.success).toBe(false);
      expect(result.error.code).toBe('NOT_FOUND');
    });

    it('should update a user', async () => {
      const userId = crypto.randomUUID();
      userStorage.push({
        id: userId,
        name: 'Original Name',
        email: 'test@example.com',
        role: 'user',
      });

      const response = await app.request(`/users/${userId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated Name' }),
      });

      expect(response.status).toBe(200);
      const result = (await response.json()) as { success: boolean; result: MockRecord };
      expect(result.result.name).toBe('Updated Name');
    });

    it('should delete a user (soft delete)', async () => {
      const userId = crypto.randomUUID();
      userStorage.push({
        id: userId,
        name: 'To Delete',
        email: 'delete@example.com',
        role: 'user',
        deletedAt: null,
      });

      const response = await app.request(`/users/${userId}`, {
        method: 'DELETE',
      });

      expect(response.status).toBe(200);
      const result = (await response.json()) as { success: boolean; result: { deleted: boolean } };
      expect(result.result.deleted).toBe(true);

      // Verify soft deleted
      expect(userStorage[0].deletedAt).not.toBeNull();
    });
  });

  describe('List Operations', () => {
    beforeEach(() => {
      userStorage.push(
        {
          id: crypto.randomUUID(),
          name: 'User 1',
          email: 'user1@example.com',
          role: 'user',
          deletedAt: null,
        },
        {
          id: crypto.randomUUID(),
          name: 'User 2',
          email: 'user2@example.com',
          role: 'admin',
          deletedAt: null,
        },
        {
          id: crypto.randomUUID(),
          name: 'User 3',
          email: 'user3@example.com',
          role: 'user',
          deletedAt: null,
        },
      );
    });

    it('should list users with pagination', async () => {
      const response = await app.request('/users?per_page=2&page=1');
      expect(response.status).toBe(200);

      const result = (await response.json()) as {
        result: MockRecord[];
        result_info: { total_count: number; per_page: number };
      };
      expect(result.result).toHaveLength(2);
      expect(result.result_info.total_count).toBe(3);
      expect(result.result_info.per_page).toBe(2);
    });

    it('should filter users by role', async () => {
      const response = await app.request('/users?role=admin');
      const result = (await response.json()) as { result: MockRecord[] };

      expect(result.result).toHaveLength(1);
      expect(result.result[0].role).toBe('admin');
    });

    it('should search users', async () => {
      const response = await app.request('/users?search=user1');
      expect(response.status).toBe(200);
      const result = (await response.json()) as { result: MockRecord[] };

      expect(result.result.length).toBeGreaterThanOrEqual(1);
      expect(result.result.some((u) => u.email.includes('user1'))).toBe(true);
    });

    it('should order users by name', async () => {
      const response = await app.request('/users?order_by=name&order_by_direction=asc');
      const result = (await response.json()) as { result: MockRecord[] };

      expect(result.result[0].name).toBe('User 1');
      expect(result.result[2].name).toBe('User 3');
    });
  });

  describe('Soft Delete & Restore', () => {
    it('should not return soft-deleted users in list', async () => {
      userStorage.push(
        {
          id: crypto.randomUUID(),
          name: 'Deleted User',
          email: 'deleted@example.com',
          role: 'user',
          deletedAt: new Date().toISOString(),
        },
        {
          id: crypto.randomUUID(),
          name: 'Active User',
          email: 'active@example.com',
          role: 'user',
          deletedAt: null,
        },
      );

      const response = await app.request('/users');
      const result = (await response.json()) as { result: MockRecord[] };

      expect(result.result).toHaveLength(1);
      expect(result.result[0].name).toBe('Active User');
    });

    it('should restore a soft-deleted user', async () => {
      const userId = crypto.randomUUID();
      userStorage.push({
        id: userId,
        name: 'Deleted User',
        email: 'deleted@example.com',
        role: 'user',
        deletedAt: new Date().toISOString(),
      });

      const response = await app.request(`/users/${userId}/restore`, {
        method: 'POST',
      });

      expect(response.status).toBe(200);
      const result = (await response.json()) as { success: boolean; result: MockRecord };
      expect(result.result.deletedAt).toBeNull();
    });
  });

  describe('Upsert', () => {
    it('should create a new user via upsert', async () => {
      const response = await app.request('/users/upsert', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'New User',
          email: 'new@example.com',
          role: 'user',
        }),
      });

      expect(response.status).toBe(201);
      const result = (await response.json()) as { success: boolean; created: boolean };
      expect(result.success).toBe(true);
      expect(result.created).toBe(true);
    });

    it('should update an existing user via upsert', async () => {
      userStorage.push({
        id: crypto.randomUUID(),
        name: 'Existing User',
        email: 'existing@example.com',
        role: 'user',
        deletedAt: null,
      });

      const response = await app.request('/users/upsert', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Updated User',
          email: 'existing@example.com',
          role: 'admin',
        }),
      });

      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        success: boolean;
        created: boolean;
        result: MockRecord;
      };
      expect(result.success).toBe(true);
      expect(result.created).toBe(false);
      expect(result.result.name).toBe('Updated User');
      expect(result.result.role).toBe('admin');
    });
  });

  describe('Batch Operations', () => {
    it('should batch create users', async () => {
      const response = await app.request('/users/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            { name: 'Batch User 1', email: 'batch1@example.com', role: 'user' },
            { name: 'Batch User 2', email: 'batch2@example.com', role: 'admin' },
          ],
        }),
      });

      expect(response.status).toBe(201);
      const result = (await response.json()) as {
        success: boolean;
        result: { created: MockRecord[] };
      };
      expect(result.success).toBe(true);
      expect(result.result.created).toHaveLength(2);
    });

    it('should batch update users', async () => {
      const user1Id = crypto.randomUUID();
      const user2Id = crypto.randomUUID();
      userStorage.push(
        { id: user1Id, name: 'User 1', email: 'u1@example.com', role: 'user', deletedAt: null },
        { id: user2Id, name: 'User 2', email: 'u2@example.com', role: 'user', deletedAt: null },
      );

      const response = await app.request('/users/batch', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            { id: user1Id, data: { name: 'Updated User 1' } },
            { id: user2Id, data: { name: 'Updated User 2' } },
          ],
        }),
      });

      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        success: boolean;
        result: { updated: MockRecord[] };
      };
      expect(result.success).toBe(true);
      expect(result.result.updated).toHaveLength(2);
    });

    it('should batch delete users', async () => {
      const user1Id = crypto.randomUUID();
      const user2Id = crypto.randomUUID();
      userStorage.push(
        { id: user1Id, name: 'User 1', email: 'u1@example.com', role: 'user', deletedAt: null },
        { id: user2Id, name: 'User 2', email: 'u2@example.com', role: 'user', deletedAt: null },
      );

      const response = await app.request('/users/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [user1Id, user2Id],
        }),
      });

      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        success: boolean;
        result: { deleted: MockRecord[] };
      };
      expect(result.success).toBe(true);
      expect(result.result.deleted).toHaveLength(2);
    });

    it('should batch restore users', async () => {
      const user1Id = crypto.randomUUID();
      const user2Id = crypto.randomUUID();
      userStorage.push(
        {
          id: user1Id,
          name: 'User 1',
          email: 'u1@example.com',
          role: 'user',
          deletedAt: new Date().toISOString(),
        },
        {
          id: user2Id,
          name: 'User 2',
          email: 'u2@example.com',
          role: 'user',
          deletedAt: new Date().toISOString(),
        },
      );

      const response = await app.request('/users/batch-restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [user1Id, user2Id],
        }),
      });

      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        success: boolean;
        result: { restored: MockRecord[] };
      };
      expect(result.success).toBe(true);
      expect(result.result.restored).toHaveLength(2);
    });

    it('should report not found items in batch update', async () => {
      const userId = crypto.randomUUID();
      userStorage.push({
        id: userId,
        name: 'User 1',
        email: 'u1@example.com',
        role: 'user',
        deletedAt: null,
      });

      const response = await app.request('/users/batch', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            { id: userId, data: { name: 'Updated' } },
            { id: 'non-existent', data: { name: 'Should Not Update' } },
          ],
        }),
      });

      // Returns 207 Multi-Status for partial success (some items not found)
      expect(response.status).toBe(207);
      const result = (await response.json()) as {
        success: boolean;
        result: { updated: MockRecord[]; notFound: string[] };
      };
      expect(result.success).toBe(true);
      expect(result.result.updated).toHaveLength(1);
      expect(result.result.notFound).toContain('non-existent');
    });
  });

  describe('Search', () => {
    beforeEach(() => {
      userStorage.push(
        {
          id: crypto.randomUUID(),
          name: 'John Smith',
          email: 'john.smith@example.com',
          role: 'user',
          deletedAt: null,
        },
        {
          id: crypto.randomUUID(),
          name: 'Jane Doe',
          email: 'jane.doe@example.com',
          role: 'admin',
          deletedAt: null,
        },
        {
          id: crypto.randomUUID(),
          name: 'Bob Johnson',
          email: 'bob.johnson@example.com',
          role: 'user',
          deletedAt: null,
        },
      );
    });

    it('should search users by name', async () => {
      const response = await app.request('/users/search?q=John');
      expect(response.status).toBe(200);

      const result = (await response.json()) as {
        success: boolean;
        result: Array<{ item: MockRecord; score: number }>;
      };
      expect(result.success).toBe(true);
      expect(result.result.length).toBeGreaterThanOrEqual(1);
    });

    it('should return scored results', async () => {
      const response = await app.request('/users/search?q=smith');
      expect(response.status).toBe(200);

      const result = (await response.json()) as {
        success: boolean;
        result: Array<{ item: MockRecord; score: number }>;
      };
      expect(result.result.every((r: { score: number }) => typeof r.score === 'number')).toBe(true);
    });
  });

  describe('Aggregations', () => {
    beforeEach(() => {
      const user1Id = crypto.randomUUID();
      const user2Id = crypto.randomUUID();

      userStorage.push(
        {
          id: user1Id,
          name: 'Author 1',
          email: 'author1@example.com',
          role: 'user',
          deletedAt: null,
        },
        {
          id: user2Id,
          name: 'Author 2',
          email: 'author2@example.com',
          role: 'user',
          deletedAt: null,
        },
      );

      postStorage.push(
        { id: crypto.randomUUID(), title: 'Post 1', authorId: user1Id, views: 100 },
        { id: crypto.randomUUID(), title: 'Post 2', authorId: user1Id, views: 200 },
        { id: crypto.randomUUID(), title: 'Post 3', authorId: user2Id, views: 50 },
      );
    });

    it('should count all posts', async () => {
      const response = await app.request('/posts/aggregate?count=*');
      const result = (await response.json()) as { result: { values: { count: number } } };

      expect(result.result.values.count).toBe(3);
    });

    it('should sum views', async () => {
      const response = await app.request('/posts/aggregate?sum=views');
      const result = (await response.json()) as { result: { values: { sumViews: number } } };

      expect(result.result.values.sumViews).toBe(350);
    });

    it('should compute average views', async () => {
      const response = await app.request('/posts/aggregate?avg=views');
      const result = (await response.json()) as { result: { values: { avgViews: number } } };

      expect(result.result.values.avgViews).toBeCloseTo(116.67, 1);
    });

    it('should group by authorId', async () => {
      const response = await app.request('/posts/aggregate?count=*&sum=views&groupBy=authorId');
      const result = (await response.json()) as { result: { groups: unknown[] } };

      expect(result.result.groups).toHaveLength(2);
    });
  });

  describe('Aggregate native field counts', () => {
    const ItemModel = defineModel({
      tableName: 'items',
      schema: z.object({
        id: z.string(),
        role: z.string(),
        age: z.number().nullable(),
        // BigInt columns: Prisma hands their values back as JS bigints.
        ownerId: z.bigint().nullable().optional(),
        views: z.bigint().nullable().optional(),
      }),
      primaryKeys: ['id'],
    });

    interface AggregateResponse {
      success: boolean;
      result: AggregateResult;
    }

    // A delegate with native `aggregate` / `groupBy`. The shared mock has
    // neither, so it only exercises the in-memory fallback. `findMany` is a
    // spy: a call means the request was computed in memory. `request` sends a
    // real request to the endpoint, so the response is serialised too.
    function nativeEndpoint(native: { aggregate?: unknown; groupBy?: unknown[] }) {
      const delegate = {
        create: vi.fn(),
        findMany: vi.fn().mockResolvedValue([
          { id: '1', role: 'user', age: 30 },
          { id: '2', role: 'guest', age: null },
        ]),
        aggregate: vi.fn().mockResolvedValue(native.aggregate),
        groupBy: vi.fn().mockResolvedValue(native.groupBy),
      };
      class ItemAggregate extends PrismaAggregateEndpoint {
        _meta = { model: ItemModel };
        prisma = { item: delegate } as unknown as PrismaClientShape;
      }
      const app = new Hono();
      app.get('/items/aggregate', async (c) => {
        const endpoint = new ItemAggregate();
        endpoint.setContext(c);
        return endpoint.handle();
      });
      const request = (query: string) => app.request(`/items/aggregate?${query}`);
      return { endpoint: new ItemAggregate(), delegate, request };
    }

    it('selects the named field in _count and returns only count<Field>', async () => {
      const { endpoint, delegate } = nativeEndpoint({ aggregate: { _count: { _all: 8, age: 6 } } });

      const result = await endpoint.aggregate({
        aggregations: [{ operation: 'count', field: 'age' }],
      });

      expect(delegate.aggregate).toHaveBeenCalledWith({
        where: {},
        _count: { _all: true, age: true },
      });
      expect(result).toEqual({ values: { countAge: 6 } });
      expect(delegate.findMany).not.toHaveBeenCalled();
    });

    it('adds the row count only when count=* is requested with the field', async () => {
      const { endpoint } = nativeEndpoint({
        aggregate: { _count: { _all: 8, age: 6, role: 8 }, _avg: { age: 31.5 } },
      });

      const result = await endpoint.aggregate({
        aggregations: [
          { operation: 'count', field: 'age' },
          { operation: 'count', field: '*' },
          { operation: 'count', field: 'role' },
          { operation: 'avg', field: 'age' },
        ],
      });

      expect(result).toEqual({ values: { countAge: 6, count: 8, countRole: 8, avgAge: 31.5 } });
    });

    it('counts fields per group natively and sorts by the native count', async () => {
      const { endpoint, delegate } = nativeEndpoint({
        groupBy: [
          { age: 30, _count: { _all: 3, role: 2 }, _avg: { age: 30 } },
          { age: null, _count: { _all: 2, role: 2 }, _avg: { age: null } },
          { age: 41, _count: { _all: 5, role: 4 }, _avg: { age: 41 } },
        ],
      });

      const result = await endpoint.aggregate({
        aggregations: [
          { operation: 'count', field: 'role' },
          { operation: 'avg', field: 'age' },
        ],
        groupBy: ['age'],
        orderBy: 'countRole',
        orderDirection: 'desc',
        limit: 2,
      });

      expect(delegate.groupBy).toHaveBeenCalledWith({
        by: ['age'],
        where: {},
        _count: { _all: true, role: true },
        _avg: { age: true },
      });
      // Exactly the requested aliases per group, group keys in their column
      // type, and no overall row count beside the groups.
      expect(result).toEqual({
        groups: [
          { key: { age: 41 }, values: { countRole: 4, avgAge: 41 } },
          { key: { age: 30 }, values: { countRole: 2, avgAge: 30 } },
        ],
        totalGroups: 3,
      });
      expect(delegate.findMany).not.toHaveBeenCalled();
    });

    it('leaves requests without a field count unchanged, row count included', async () => {
      const ungrouped = nativeEndpoint({ aggregate: { _count: 8, _sum: { age: 240 } } });
      const sumOnly = await ungrouped.endpoint.aggregate({
        aggregations: [{ operation: 'sum', field: 'age' }],
      });
      expect(ungrouped.delegate.aggregate).toHaveBeenCalledWith({
        where: {},
        _count: true,
        _sum: { age: true },
      });
      expect(JSON.stringify(sumOnly)).toBe('{"values":{"count":8,"sumAge":240},"groups":[]}');

      const grouped = nativeEndpoint({
        groupBy: [
          { role: 'user', _count: 3 },
          { role: 'guest', _count: 5 },
        ],
      });
      const byRole = await grouped.endpoint.aggregate({
        aggregations: [{ operation: 'count', field: '*' }],
        groupBy: ['role'],
      });
      expect(grouped.delegate.groupBy).toHaveBeenCalledWith({
        by: ['role'],
        where: {},
        _count: true,
      });
      expect(JSON.stringify(byRole)).toBe(
        '{"values":{"count":8},"groups":[{"key":{"role":"user"},"values":{"count":3}},{"key":{"role":"guest"},"values":{"count":5}}],"totalGroups":2}',
      );
    });

    it('still computes countDistinct and having in memory', async () => {
      const distinct = nativeEndpoint({});
      const distinctResult = await distinct.endpoint.aggregate({
        aggregations: [
          { operation: 'count', field: 'age' },
          { operation: 'countDistinct', field: 'role' },
        ],
      });
      expect(distinctResult).toEqual({ values: { countAge: 1, countDistinctRole: 2 } });
      expect(distinct.delegate.findMany).toHaveBeenCalledTimes(1);
      expect(distinct.delegate.aggregate).not.toHaveBeenCalled();

      const having = nativeEndpoint({});
      await having.endpoint.aggregate({
        aggregations: [{ operation: 'count', field: 'age' }],
        groupBy: ['role'],
        having: { countAge: { gte: 1 } },
      });
      expect(having.delegate.findMany).toHaveBeenCalledTimes(1);
      expect(having.delegate.groupBy).not.toHaveBeenCalled();
    });

    it('answers a field count that carries an alias from rows, alias kept', async () => {
      // The native mapping names every value by operation and field, so an
      // aliased request stays on the path that honours the alias.
      const counted = nativeEndpoint({ aggregate: { _count: { _all: 8, age: 6 } } });
      const countedResult = await counted.endpoint.aggregate({
        aggregations: [{ operation: 'count', field: 'age', alias: 'withAge' }],
      });
      expect(countedResult).toEqual({ values: { withAge: 1 } });
      expect(counted.delegate.aggregate).not.toHaveBeenCalled();
      expect(counted.delegate.findMany).toHaveBeenCalledTimes(1);

      const summed = nativeEndpoint({
        aggregate: { _count: { _all: 8, age: 6 }, _sum: { age: 240 } },
      });
      const summedResult = await summed.endpoint.aggregate({
        aggregations: [
          { operation: 'count', field: 'age' },
          { operation: 'sum', field: 'age', alias: 'totalAge' },
        ],
      });
      expect(summedResult).toEqual({ values: { countAge: 1, totalAge: 30 } });
      expect(summed.delegate.aggregate).not.toHaveBeenCalled();
    });

    it('answers a count of a name no Prisma field can have from rows', async () => {
      // `_all` is where Prisma's `_count` reports the row count: selecting it
      // as a field would report every row for a column that does not exist.
      const reserved = nativeEndpoint({ aggregate: { _count: { _all: 8 } } });
      const reservedResult = await reserved.endpoint.aggregate({
        aggregations: [{ operation: 'count', field: '_all' }],
      });
      expect(reservedResult).toEqual({ values: { count_all: 0 } });
      expect(reserved.delegate.aggregate).not.toHaveBeenCalled();

      const inherited = nativeEndpoint({ aggregate: { _count: { _all: 8 } } });
      const inheritedResult = await inherited.endpoint.aggregate({
        aggregations: [{ operation: 'count', field: '__proto__' }],
      });
      expect(typeof inheritedResult.values?.count__proto__).toBe('number');
      expect(inherited.delegate.aggregate).not.toHaveBeenCalled();
    });

    it('answers a field count in the database when the native result holds a bigint', async () => {
      // Such a request used to be answered from rows, to keep the bigint out
      // of the JSON response. Its group key is the string it was then.
      const grouped = nativeEndpoint({
        groupBy: [{ ownerId: BigInt(7), _count: { _all: 2, age: 1 } }],
      });
      const byOwner = await grouped.endpoint.aggregate({
        aggregations: [{ operation: 'count', field: 'age' }],
        groupBy: ['ownerId'],
      });
      expect(grouped.delegate.groupBy).toHaveBeenCalledTimes(1);
      expect(byOwner).toEqual({
        groups: [{ key: { ownerId: '7' }, values: { countAge: 1 } }],
        totalGroups: 1,
      });
      expect(JSON.stringify(byOwner)).toContain('"ownerId":"7"');
      expect(grouped.delegate.findMany).not.toHaveBeenCalled();

      // `sum` / `min` / `max` over a BigInt column are the database's values.
      // From rows they were 0 / null / null: the in-memory path sums and
      // compares JS numbers only.
      const ungrouped = nativeEndpoint({
        aggregate: {
          _count: { _all: 2, age: 1 },
          _sum: { views: BigInt(12) },
          _min: { views: BigInt(3) },
          _max: { views: BigInt(9) },
        },
      });
      const overViews = await ungrouped.endpoint.aggregate({
        aggregations: [
          { operation: 'count', field: 'age' },
          { operation: 'sum', field: 'views' },
          { operation: 'min', field: 'views' },
          { operation: 'max', field: 'views' },
        ],
      });
      expect(overViews).toEqual({
        values: { countAge: 1, sumViews: 12, minViews: 3, maxViews: 9 },
      });
      expect(ungrouped.delegate.findMany).not.toHaveBeenCalled();
    });

    // Prisma returns a JS bigint for a BigInt column: as a group key, and from
    // `_sum` / `_min` / `_max`. `JSON.stringify` throws on one, so these send a
    // real request: the response body has to be built, not only the result.
    describe('BigInt columns', () => {
      it('answers ?count=*&groupBy=<BigInt column> with the group key as a string', async () => {
        const { request, delegate } = nativeEndpoint({
          groupBy: [
            { ownerId: BigInt(7), _count: 2 },
            { ownerId: BigInt('9007199254740993'), _count: 1 },
            { ownerId: null, _count: 4 },
          ],
        });

        const response = await request('count=*&groupBy=ownerId');

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          success: true,
          result: {
            values: { count: 7 },
            groups: [
              { key: { ownerId: '7' }, values: { count: 2 } },
              // Above Number.MAX_SAFE_INTEGER: the string keeps every digit.
              { key: { ownerId: '9007199254740993' }, values: { count: 1 } },
              { key: { ownerId: null }, values: { count: 4 } },
            ],
            totalGroups: 3,
          },
        });
        expect(delegate.findMany).not.toHaveBeenCalled();
      });

      it('answers ?sum=<BigInt column> with a number', async () => {
        const { request, delegate } = nativeEndpoint({
          aggregate: { _count: 3, _sum: { views: BigInt(350) } },
        });

        const response = await request('sum=views');

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          success: true,
          result: { values: { count: 3, sumViews: 350 }, groups: [] },
        });
        expect(delegate.findMany).not.toHaveBeenCalled();
      });

      it('answers ?min=<BigInt column>&max=<BigInt column> with numbers', async () => {
        const { request, delegate } = nativeEndpoint({
          aggregate: { _count: 3, _min: { views: BigInt(50) }, _max: { views: BigInt(200) } },
        });

        const response = await request('min=views&max=views');

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          success: true,
          result: { values: { count: 3, minViews: 50, maxViews: 200 }, groups: [] },
        });
        expect(delegate.findMany).not.toHaveBeenCalled();
      });

      it('answers a grouped sum / min / max over a BigInt column with numbers', async () => {
        const { request, delegate } = nativeEndpoint({
          groupBy: [
            {
              role: 'user',
              _count: 2,
              _sum: { views: BigInt(300) },
              _min: { views: BigInt(100) },
              _max: { views: BigInt(200) },
            },
            // No views in the group: Prisma reports null for each.
            {
              role: 'guest',
              _count: 1,
              _sum: { views: null },
              _min: { views: null },
              _max: { views: null },
            },
          ],
        });

        const response = await request('sum=views&min=views&max=views&groupBy=role');

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          success: true,
          result: {
            values: { count: 3 },
            groups: [
              {
                key: { role: 'user' },
                values: { count: 2, sumViews: 300, minViews: 100, maxViews: 200 },
              },
              {
                key: { role: 'guest' },
                values: { count: 1, sumViews: 0, minViews: null, maxViews: null },
              },
            ],
            totalGroups: 2,
          },
        });
        expect(delegate.findMany).not.toHaveBeenCalled();
      });

      it('sorts groups by a sum over a BigInt column', async () => {
        const { request, delegate } = nativeEndpoint({
          groupBy: [
            { role: 'guest', _count: 1, _sum: { views: BigInt(50) } },
            { role: 'user', _count: 2, _sum: { views: BigInt(300) } },
            { role: 'admin', _count: 1, _sum: { views: BigInt(120) } },
          ],
        });

        const response = await request(
          'sum=views&groupBy=role&orderBy=sumViews&orderDirection=desc&limit=2',
        );

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          success: true,
          result: {
            values: { count: 4 },
            groups: [
              { key: { role: 'user' }, values: { count: 2, sumViews: 300 } },
              { key: { role: 'admin' }, values: { count: 1, sumViews: 120 } },
            ],
            totalGroups: 3,
          },
        });
        // The database's sums, not ones recomputed from rows.
        expect(delegate.findMany).not.toHaveBeenCalled();
      });

      it('answers a field count grouped by a BigInt column, with a sum over one', async () => {
        const { request, delegate } = nativeEndpoint({
          groupBy: [
            { ownerId: BigInt(7), _count: { _all: 2, age: 1 }, _sum: { views: BigInt(350) } },
            {
              ownerId: BigInt('9007199254740993'),
              _count: { _all: 1, age: 1 },
              _sum: { views: null },
            },
          ],
        });

        const response = await request('count=age&sum=views&groupBy=ownerId');

        expect(response.status).toBe(200);
        // The field-count envelope: the groups, with no overall row count.
        expect(await response.json()).toEqual({
          success: true,
          result: {
            groups: [
              { key: { ownerId: '7' }, values: { countAge: 1, sumViews: 350 } },
              { key: { ownerId: '9007199254740993' }, values: { countAge: 1, sumViews: 0 } },
            ],
            totalGroups: 2,
          },
        });
        expect(delegate.findMany).not.toHaveBeenCalled();
      });

      it('rounds a BigInt aggregate beyond Number.MAX_SAFE_INTEGER to the nearest number', async () => {
        const { request } = nativeEndpoint({
          aggregate: {
            _count: 2,
            _sum: { views: BigInt('9007199254740993') },
            _min: { views: BigInt('-9007199254740993') },
            _max: { views: BigInt('9223372036854775807') },
          },
        });

        const response = await request('sum=views&min=views&max=views');

        expect(response.status).toBe(200);
        const body = (await response.json()) as AggregateResponse;
        // 2^53 + 1 and its negative round to ±2^53; the largest value a BigInt
        // column holds, 2^63 - 1, rounds to 2^63.
        expect(body.result.values).toEqual({
          count: 2,
          sumViews: 2 ** 53,
          minViews: -(2 ** 53),
          maxViews: 2 ** 63,
        });
      });
    });
  });

  describe('Aggregate operator-syntax filters', () => {
    beforeEach(() => {
      postStorage.push(
        { id: crypto.randomUUID(), title: 'Post 1', authorId: 'a1', views: 100 },
        { id: crypto.randomUUID(), title: 'Post 2', authorId: 'a1', views: 200 },
        { id: crypto.randomUUID(), title: 'Post 3', authorId: 'a1', views: 50 },
      );
    });

    it('honors the documented between operator (mishandled by the old switch)', async () => {
      injectedAggregateFilters = { views: { between: [75, 150] } };
      const response = await app.request('/posts/aggregate-filtered?count=*');

      expect(response.status).toBe(200);
      const result = (await response.json()) as { result: { values: { count: number } } };
      // Only the views=100 post is in [75, 150].
      expect(result.result.values.count).toBe(1);
    });

    it('ANDs multiple operators on the same field instead of overwriting', async () => {
      injectedAggregateFilters = { views: { gte: 100, lte: 200 } };
      const response = await app.request('/posts/aggregate-filtered?count=*');

      expect(response.status).toBe(200);
      const result = (await response.json()) as { result: { values: { count: number } } };
      // Posts with 100 <= views <= 200: the 100 and 200 posts (the 50 is excluded).
      // A regression that drops the gte would also count the 50 post (=3).
      expect(result.result.values.count).toBe(2);
    });

    it('matches nothing for an unknown/untrusted operator instead of forwarding it', async () => {
      // `contains` is a real Prisma operator that must NOT be reachable via an
      // untrusted aggregate filter. The old default-case forwarded it verbatim.
      injectedAggregateFilters = { views: { contains: '0' } as Record<string, unknown> };
      const response = await app.request('/posts/aggregate-filtered?count=*');

      expect(response.status).toBe(200);
      const result = (await response.json()) as { result: { values: { count: number } } };
      expect(result.result.values.count).toBe(0);
    });

    it('list path: two range operators on one field ANDs (no per-field overwrite)', async () => {
      // ?views[gte]=100&views[lte]=200 produces two FilterConditions on `views`.
      // buildPrismaWhere must merge them (AND) rather than letting the second
      // overwrite the first — otherwise the gte is lost and the 50 post leaks in.
      const response = await app.request('/posts-ranged?views[gte]=100&views[lte]=200');

      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        result: Array<{ views: number }>;
        result_info: { total_count: number };
      };
      const views = result.result.map((p) => p.views).sort((a, b) => a - b);
      expect(views).toEqual([100, 200]);
    });
  });

  describe('Managed timestamps (Model.timestamps)', () => {
    // Under a clock that advances on every read, values agree only when they
    // come from the same read.
    const stampsOf = (call: unknown[]): unknown[] => {
      const { data } = call[0] as { data: Record<string, unknown> };
      return [data.createdAt, data.updatedAt];
    };

    it('create hands Prisma one instant as createdAt and updatedAt', async () => {
      const response = await withTickingClock(async () =>
        app.request('/stamped-users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Stamped', email: 'stamped@example.com' }),
        }),
      );
      expect(response.status).toBe(201);

      const [createdAt, updatedAt] = stampsOf(mockPrisma.user.create.mock.calls[0]);
      expect(typeof createdAt).toBe('number');
      expect(updatedAt).toBe(createdAt);
    });

    it('batch create hands Prisma one instant for every row of the batch', async () => {
      const response = await withTickingClock(async () =>
        app.request('/stamped-users/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [
              { name: 'Stamped 1', email: 'stamped1@example.com' },
              { name: 'Stamped 2', email: 'stamped2@example.com' },
              { name: 'Stamped 3', email: 'stamped3@example.com' },
            ],
          }),
        }),
      );
      expect(response.status).toBe(201);

      const calls = mockPrisma.user.create.mock.calls;
      expect(calls).toHaveLength(3);
      const stamps = calls.flatMap(stampsOf);
      expect(typeof stamps[0]).toBe('number');
      expect(new Set(stamps).size).toBe(1);
    });
  });

  describe('Clone', () => {
    it('clones a record with a fresh primary key, copying source data', async () => {
      const sourceId = crypto.randomUUID();
      userStorage.push({
        id: sourceId,
        name: 'Clone Source',
        email: 'source@example.com',
        role: 'user',
      });

      const response = await app.request(`/users/${sourceId}/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(response.status).toBe(201);
      const result = (await response.json()) as {
        success: boolean;
        result: { id: string; name: string; email: string; role: string };
      };
      expect(result.success).toBe(true);
      expect(result.result.id).toBeDefined();
      expect(result.result.id).not.toBe(sourceId);
      expect(result.result.name).toBe('Clone Source');
      expect(result.result.email).toBe('source@example.com');
      expect(result.result.role).toBe('user');

      expect(userStorage).toHaveLength(2);
    });

    it('applies body overrides on top of the cloned data', async () => {
      const sourceId = crypto.randomUUID();
      userStorage.push({
        id: sourceId,
        name: 'Original Name',
        email: 'orig@example.com',
        role: 'user',
      });

      const response = await app.request(`/users/${sourceId}/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Override Name', email: 'new@example.com' }),
      });

      expect(response.status).toBe(201);
      const result = (await response.json()) as {
        success: boolean;
        result: { name: string; email: string; role: string };
      };
      expect(result.result.name).toBe('Override Name');
      expect(result.result.email).toBe('new@example.com');
      expect(result.result.role).toBe('user');
    });

    it('returns 404 when the source id does not exist', async () => {
      const response = await app.request(`/users/${crypto.randomUUID()}/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(response.status).toBe(404);
    });

    it('returns 404 when the source row is soft-deleted', async () => {
      const sourceId = crypto.randomUUID();
      userStorage.push({
        id: sourceId,
        name: 'Soft Deleted',
        email: 'sd@example.com',
        role: 'user',
        deletedAt: new Date().toISOString(),
      });

      const response = await app.request(`/users/${sourceId}/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(response.status).toBe(404);
    });
  });

  describe('Version Rollback', () => {
    beforeEach(() => {
      setVersioningStorage(new MemoryVersioningStorage());
    });

    it('returns 404 NOT_FOUND when rolling back a record that no longer exists', async () => {
      const userId = crypto.randomUUID();

      // Seed a version so the base handler passes its version-existence check,
      // but leave the table empty so the adapter's rollback finds no record.
      const manager = createVersionManager(
        VersionedUserModel.versioning,
        VersionedUserModel.tableName,
      );
      await manager.saveVersion(userId, {
        id: userId,
        name: 'Gone',
        email: 'gone@example.com',
        role: 'user',
        version: 1,
      });

      const response = await app.request(`/users/${userId}/versions/1/rollback`, {
        method: 'POST',
      });

      expect(response.status).toBe(404);
      const result = (await response.json()) as { success: boolean; error: { code: string } };
      expect(result.success).toBe(false);
      expect(result.error.code).toBe('NOT_FOUND');
    });
  });
});

// ============================================================================
// Delegate Name Resolution Tests
// ============================================================================
// There is no mapping registry: module-global mutable state silently diverges
// across Workers isolates. Irregular names are static wiring on the model
// meta — an explicit string `Model.table` (or `RelationConfig.table` for
// relations) names the client delegate; everything else uses the pure
// camelCase+singularize derivation.

describe('Prisma Delegate Name Resolution', () => {
  describe('resolvePrismaDelegateName', () => {
    it('uses an explicit string Model.table as the delegate name (override wins)', async () => {
      await expect(
        resolvePrismaDelegateName({ tableName: 'people', table: 'humanBeing' }),
      ).resolves.toBe('humanBeing');
    });

    it('ignores a non-string table (e.g. a Drizzle table object) and derives from tableName', async () => {
      await expect(
        resolvePrismaDelegateName({ tableName: 'users', table: { columns: {} } }),
      ).resolves.toBe('user');
    });

    it('ignores an empty-string table and derives from tableName', async () => {
      await expect(resolvePrismaDelegateName({ tableName: 'users', table: '' })).resolves.toBe(
        'user',
      );
    });

    it('derives camelCase + singular when no override is set', async () => {
      await expect(resolvePrismaDelegateName({ tableName: 'user_profiles' })).resolves.toBe(
        'userProfile',
      );
    });
  });

  describe('getModelName derivation', () => {
    it('singularizes regular plurals', async () => {
      await expect(getModelName('users')).resolves.toBe('user');
    });

    it('handles irregular plurals via the pluralize library', async () => {
      await expect(getModelName('people')).resolves.toBe('person');
      await expect(getModelName('children')).resolves.toBe('child');
    });

    it('converts snake_case to camelCase', async () => {
      await expect(getModelName('user_profiles')).resolves.toBe('userProfile');
    });

    it('converts kebab-case to camelCase', async () => {
      await expect(getModelName('order-items')).resolves.toBe('orderItem');
    });
  });

  describe('Model.table override end-to-end', () => {
    it('routes the endpoint to the explicitly named delegate', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const count = vi.fn().mockResolvedValue(0);
      // The derivation for 'people' is 'person', which does NOT exist on this
      // client — only the explicit `table: 'humanBeing'` override can succeed.
      // (`create` is present because the delegate-shape guard requires it.)
      const mockClient = {
        humanBeing: { create: vi.fn(), findMany, count },
      };

      const peopleModel = defineModel({
        tableName: 'people',
        table: 'humanBeing',
        schema: z.object({
          id: z.string().uuid(),
          name: z.string(),
        }),
      });

      class PeopleList extends PrismaListEndpoint {
        _meta = { model: peopleModel };
        prisma = mockClient as unknown as PrismaClientShape;
        schema = { tags: ['People'], summary: 'List people' };
      }

      const app = new Hono();
      app.get('/people', async (c) => {
        const endpoint = new PeopleList();
        endpoint.setContext(c);
        return endpoint.handle();
      });

      const response = await app.request('/people');
      expect(response.status).toBe(200);
      expect(findMany).toHaveBeenCalled();
    });
  });

  describe('Error messages', () => {
    it('suggests the Model.table override (not the deleted registry) when a model is missing', async () => {
      const mockClient = {
        user: { create: vi.fn() },
        post: { create: vi.fn() },
        comment: { create: vi.fn() },
      };

      // Try to access a non-existent model
      const badModel = defineModel({
        tableName: 'nonexistent',
        schema: z.object({ id: z.string() }),
      });

      const badMeta = { model: badModel };

      class BadEndpoint extends PrismaListEndpoint {
        _meta = badMeta;
        prisma = mockClient as unknown as PrismaClientShape;
        schema = { tags: ['Bad'], summary: 'Bad endpoint' };
      }

      const app = new Hono();
      const endpoint = new BadEndpoint();

      app.get('/bad', async (c) => {
        try {
          // This should throw an error with helpful message
          await endpoint.list({ filters: [], options: {} });
          return c.json({ success: true });
        } catch (error) {
          // The error message should point at the static `table` wiring on the
          // model meta — the registry it used to suggest no longer exists.
          const message = (error as Error).message;
          expect(message).toContain('not found');
          expect(message).toContain('defineModel');
          expect(message).toContain("table: '<prismaDelegateName>'");
          expect(message).not.toContain('registerPrismaModelMapping');
          return c.json({ error: message }, 500);
        }
      });

      const response = await app.request('/bad');
      expect(response.status).toBe(500);

      const result = (await response.json()) as { error: string };
      expect(result.error).toContain('not found');
    });
  });
});

// ============================================================================
// Misconfiguration envelope
// ============================================================================

describe('getPrismaModel misconfiguration', () => {
  it('unknown delegate rejects with ConfigurationException (500 CONFIGURATION_ERROR)', async () => {
    // A client with no delegates at all: request-time misconfiguration must
    // surface as the canonical envelope error, not an unmapped plain Error.
    const emptyClient = {} as PrismaClientShape;

    await expect(getPrismaModel(emptyClient, { tableName: 'ghosts' })).rejects.toMatchObject({
      name: 'ConfigurationException',
      code: 'CONFIGURATION_ERROR',
      status: 500,
    });
  });
});
