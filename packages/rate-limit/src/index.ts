// Types

// Exception
export { RateLimitExceededException } from './exceptions';
// Middleware + storage feature (set/get/getRequired/resolve quartet + registry)
export {
  createRateLimitMiddleware,
  DEFAULT_RATE_LIMIT_KEY_PREFIX,
  getRateLimitStorage,
  getRateLimitStorageRequired,
  rateLimitStorageRegistry,
  resetRateLimit,
  resolveRateLimitStorage,
  setRateLimitStorage,
} from './middleware';
export type { KVRateLimitStorageOptions } from './storage/cloudflare-kv';
export { KVRateLimitStorage } from './storage/cloudflare-kv';
export type { MemoryRateLimitStorageOptions } from './storage/memory';
// Storage implementations
export { MemoryRateLimitStorage } from './storage/memory';
export type { RedisRateLimitClient, RedisRateLimitStorageOptions } from './storage/redis';
export { RedisRateLimitStorage } from './storage/redis';
export type {
  FixedWindowEntry,
  KeyExtractor,
  KeyStrategy,
  OnRateLimitExceeded,
  PathPattern,
  RateLimitAlgorithm,
  RateLimitConfig,
  RateLimitEntry,
  RateLimitEnv,
  RateLimitResult,
  RateLimitStorage,
  RateLimitTier,
  SlidingWindowEntry,
  TierFunction,
} from './types';
// Utilities
export {
  extractAPIKey,
  extractIP,
  extractUserId,
  generateKey,
  matchPath,
  shouldSkipPath,
} from './utils';
