// Types

// Cross-package storage contracts (owned by core)
export type {
  CacheEntry,
  CacheSetOptions,
  CacheStats,
  CacheStorage,
  FixedWindowEntry,
  IdempotencyEntry,
  IdempotencyStorage,
  RateLimitEntry,
  RateLimitStorage,
  SlidingWindowEntry,
} from './contracts';
export type { StorageFeature, StorageFeatureOptions } from './feature';
// Shared storage-feature helper
export { createStorageFeature } from './feature';
// Helpers
export {
  getAPIKeyStorageRequired,
  getAuditStorageRequired,
  getLoggingStorageRequired,
  getStorage,
  getVersioningStorageRequired,
  resolveAPIKeyStorage,
  resolveAuditStorage,
  resolveLoggingStorage,
  resolveVersioningStorage,
} from './helpers';
export type { MemoryTtlStoreOptions } from './memory-ttl-store';

// Generic TTL Map store composed by the in-memory cache/rate-limit/idempotency backends
export { MemoryTtlStore } from './memory-ttl-store';
// Middleware
export {
  createAPIKeyStorageMiddleware,
  createApprovalStorageMiddleware,
  createAuditStorageMiddleware,
  createCacheStorageMiddleware,
  createIdempotencyStorageMiddleware,
  createLoggingStorageMiddleware,
  createRateLimitStorageMiddleware,
  createStorageMiddleware,
  createVersioningStorageMiddleware,
} from './middleware';
// Registry
export { StorageRegistry } from './registry';
export type { StorageEnv, StorageMiddlewareConfig } from './types';
