// Types

// Key generation utilities. The generator + invalidation-pattern helpers are
// owned by core (`hono-crud/internal`) so the config-API cache path and the
// `withCache` mixin share ONE key format; `parseCacheKey` lives only here.
export {
  createInvalidationPattern,
  createRelatedPatterns,
  generateCacheKey,
  matchesPattern,
} from 'hono-crud/internal';
export { parseCacheKey } from './key-generator';
export type { CacheEndpointMethods, CacheInvalidationMethods } from './mixin';
// Mixins and global storage (set/get/getRequired/resolve quartet + registry)
export {
  cacheStorageRegistry,
  getCacheStorage,
  getCacheStorageRequired,
  resolveCacheStorage,
  setCacheStorage,
  withCache,
  withCacheInvalidation,
} from './mixin';
export type { KVCacheStorageOptions } from './storage/cloudflare-kv';
export { KVCacheStorage } from './storage/cloudflare-kv';
export type { MemoryCacheStorageOptions } from './storage/memory';
// Storage implementations
export { MemoryCacheStorage } from './storage/memory';
export type { RedisCacheStorageOptions, RedisClient } from './storage/redis';
export { RedisCacheStorage } from './storage/redis';
export type {
  CacheConfig,
  CacheEntry,
  CacheInvalidationConfig,
  CacheKeyOptions,
  CacheSetOptions,
  CacheStats,
  CacheStorage,
  InvalidationPatternOptions,
  InvalidationStrategy,
} from './types';
