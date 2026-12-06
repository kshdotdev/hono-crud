// ============================================================================
// Type Exports
// ============================================================================

export type {
  // User types
  AuthUser,
  AuthType,
  AuthEnv,
  // JWT types
  JWTAlgorithm,
  JWTClaims,
  JWTConfig,
  ValidatedJWTClaims,
  // API Key types
  APIKeyEntry,
  APIKeyLookupResult,
  APIKeyConfig,
  // Auth config types
  PathPattern,
  AuthConfig,
  // Guard types
  AuthorizationCheck,
  OwnershipExtractor,
  Guard,
  // Endpoint types
  EndpointAuthConfig,
} from './types';

export {
  // JWT claims validation
  JWTClaimsSchema,
  parseJWTClaims,
  safeParseJWTClaims,
  // Supported signing algorithms (single source for the JWTAlgorithm union)
  JWT_ALGORITHMS,
} from './types';

// ============================================================================
// Middleware Exports
// ============================================================================

// JWT middleware
export { createJWTMiddleware, verifyJWT, decodeJWT } from './middleware/jwt';

// API Key middleware
export {
  createAPIKeyMiddleware,
  validateAPIKey,
  defaultHashAPIKey,
} from './middleware/api-key';

// Session middleware (external auth libraries: better-auth, Lucia, ...)
export { createSessionAuthMiddleware } from './middleware/session';
export type { SessionAuthConfig } from './middleware/session';

// Combined middleware
export {
  createAuthMiddleware,
  optionalAuth,
  requireAuthentication,
} from './middleware/combined';

// ============================================================================
// Guard Exports
// ============================================================================

export {
  // Role guards
  requireRoles,
  requireAllRoles,
  // Permission guards
  requirePermissions,
  requireAnyPermission,
  // Custom guards
  requireAuth,
  requireOwnership,
  requireOwnershipOrRole,
  // Guard composition
  allOf,
  anyOf,
  // Utility guards
  denyAll,
  allowAll,
  requireAuthenticated,
  // Policy guard (row-level / field-level — Model.policies)
  requirePolicy,
  POLICIES_CONTEXT_KEY,
  // Approval guard (Human-in-the-Loop deferred execution)
  requireApproval,
} from './guards';

// Approval storage (set/get/getRequired/resolve quartet + registry)
export {
  MemoryApprovalStorage,
  approvalStorageRegistry,
  setApprovalStorage,
  getApprovalStorage,
  getApprovalStorageRequired,
  resolveApprovalStorage,
} from './storage/approval-memory';
export { parseIso8601Duration } from './utils/duration';

// ============================================================================
// Approval Type Exports
// ============================================================================

// Runtime validator for PendingAction rows read from durable backends —
// its own JSDoc directs storage-adapter authors to parse with it, so it
// ships alongside the derived type.
export { PendingActionSchema } from './types';
export type {
  ApprovalConfig,
  ApprovalStorage,
  PendingAction,
  PendingActionStatus,
  ActionSource,
} from './types';

// ============================================================================
// Context Accessor Exports
// ============================================================================

export {
  getAuthType,
  getUser,
  getUserId,
  getUserPermissions,
  getUserRoles,
  hasAllPermissions,
  hasAllRoles,
  hasAnyRole,
  hasPermission,
  hasRole,
  setAuthContext,
} from './context';

// ============================================================================
// Endpoint Exports
// ============================================================================

export { AuthenticatedEndpoint, withAuth } from './endpoint';
export type { AuthEndpointMethods } from './endpoint';

// ============================================================================
// Storage Exports
// ============================================================================

export { hashAPIKey } from './hash';
export {
  MemoryAPIKeyStorage,
  generateAPIKey,
  isValidAPIKeyFormat,
  apiKeyStorageRegistry,
  setAPIKeyStorage,
  getAPIKeyStorage,
  getAPIKeyStorageRequired,
  resolveAPIKeyStorage,
} from './storage/memory';

// ============================================================================
// Validator Exports
// ============================================================================

export { validateJWTClaims } from './validators/jwt-claims';
export type { JWTClaimsValidationOptions } from './validators/jwt-claims';

export { validateAPIKeyEntry } from './validators/api-key';
