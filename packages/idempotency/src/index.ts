// Middleware + storage feature (set/get/getRequired/resolve quartet + registry)

// Exceptions
export { IdempotencyConflictException, IdempotencyKeyRequiredException } from './exceptions';
export {
  createIdempotencyMiddleware,
  getIdempotencyStorage,
  getIdempotencyStorageRequired,
  idempotencyStorageRegistry,
  resolveIdempotencyStorage,
  setIdempotencyStorage,
} from './middleware';
export type { DOIdempotencyStorageOptions } from './storage/durable-object';
// Cloudflare Durable Objects — the edge-native backend (atomic lock via DO CAS).
export { DOIdempotencyStorage, IdempotencyDurableObject } from './storage/durable-object';
export type { MemoryIdempotencyStorageOptions } from './storage/memory';
// Storage implementations
export { MemoryIdempotencyStorage } from './storage/memory';
export type { RedisIdempotencyClient, RedisIdempotencyStorageOptions } from './storage/redis';
export { RedisIdempotencyStorage } from './storage/redis';

// Types
export type { IdempotencyConfig, IdempotencyEntry, IdempotencyStorage } from './types';
