// ============================================================================
// Type Exports
// ============================================================================

export type {
  APIKeyConfig,
  // API Key types
  APIKeyEntry,
  APIKeyLookupResult,
  AuthConfig,
  AuthEnv,
  // Guard types
  AuthorizationCheck,
  AuthType,
  // User types
  AuthUser,
  // Endpoint types
  EndpointAuthConfig,
  Guard,
  // JWT types
  JWTAlgorithm,
  JWTClaims,
  JWTConfig,
  OwnershipExtractor,
  // Auth config types
  PathPattern,
  ValidatedJWTClaims,
} from './types';

export {
  // Supported signing algorithms (single source for the JWTAlgorithm union)
  JWT_ALGORITHMS,
  // JWT claims validation
  JWTClaimsSchema,
  parseJWTClaims,
  safeParseJWTClaims,
} from './types';

// ============================================================================
// Middleware Exports
// ============================================================================

// API Key middleware
export {
  createAPIKeyMiddleware,
  defaultHashAPIKey,
  validateAPIKey,
} from './middleware/api-key';
// Combined middleware
export {
  createAuthMiddleware,
  optionalAuth,
  requireAuthentication,
} from './middleware/combined';
// JWT middleware
export { createJWTMiddleware, decodeJWT, verifyJWT } from './middleware/jwt';
export type { SessionAuthConfig } from './middleware/session';
// Session middleware (external auth libraries: better-auth, Lucia, ...)
export { createSessionAuthMiddleware } from './middleware/session';

// ============================================================================
// Guard Exports
// ============================================================================

export {
  // Guard composition
  allOf,
  allowAll,
  anyOf,
  // Utility guards
  denyAll,
  POLICIES_CONTEXT_KEY,
  requireAllRoles,
  requireAnyPermission,
  // Approval guard (Human-in-the-Loop deferred execution)
  requireApproval,
  // Custom guards
  requireAuth,
  requireAuthenticated,
  requireOwnership,
  requireOwnershipOrRole,
  // Permission guards
  requirePermissions,
  // Policy guard (row-level / field-level — Model.policies)
  requirePolicy,
  // Role guards
  requireRoles,
} from './guards';

// Approval storage (set/get/getRequired/resolve quartet + registry)
export {
  approvalStorageRegistry,
  getApprovalStorage,
  getApprovalStorageRequired,
  MemoryApprovalStorage,
  resolveApprovalStorage,
  setApprovalStorage,
} from './storage/approval-memory';
export { parseIso8601Duration } from './utils/duration';

// ============================================================================
// Approval Type Exports
// ============================================================================

export type {
  ActionSource,
  ApprovalConfig,
  ApprovalStorage,
  PendingAction,
  PendingActionStatus,
} from './types';
// Runtime validator for PendingAction rows read from durable backends —
// its own JSDoc directs storage-adapter authors to parse with it, so it
// ships alongside the derived type.
export { PendingActionSchema } from './types';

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

export type { AuthEndpointMethods } from './endpoint';
export { AuthenticatedEndpoint, withAuth } from './endpoint';

// ============================================================================
// Storage Exports
// ============================================================================

export { hashAPIKey } from './hash';
export {
  apiKeyStorageRegistry,
  generateAPIKey,
  getAPIKeyStorage,
  getAPIKeyStorageRequired,
  isValidAPIKeyFormat,
  MemoryAPIKeyStorage,
  resolveAPIKeyStorage,
  setAPIKeyStorage,
} from './storage/memory';

// ============================================================================
// Validator Exports
// ============================================================================

export { validateAPIKeyEntry } from './validators/api-key';
export type { JWTClaimsValidationOptions } from './validators/jwt-claims';
export { validateJWTClaims } from './validators/jwt-claims';
