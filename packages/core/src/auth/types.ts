import type { Context, Env, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { PathPattern } from '../utils/path-match';

// ============================================================================
// User Types
// ============================================================================

/**
 * User information stored in context after authentication.
 */
export interface AuthUser {
  /** Unique user identifier */
  id: string;
  /** User's email address */
  email?: string;
  /** User's assigned roles (e.g., ['admin', 'moderator']) */
  roles?: string[];
  /** User's permissions (e.g., ['users:read', 'users:write']) */
  permissions?: string[];
  /** Additional user metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Type of authentication used. `'session'` is for cookie/bearer sessions
 * resolved by an external auth library (e.g. Better Auth) and mapped onto
 * the auth context with `setAuthContext`.
 */
export type AuthType = 'jwt' | 'api-key' | 'session' | 'none';

// ============================================================================
// Environment Types
// ============================================================================

/**
 * Hono environment variables for authentication.
 * Extend your app's Env with this for type-safe context access.
 *
 * @example
 * ```ts
 * const app = new Hono<AuthEnv>();
 * app.get('/me', (c) => {
 *   const userId = c.var.userId; // string | undefined
 *   const user = c.var.user;     // AuthUser | undefined
 * });
 * ```
 */
export interface AuthEnv extends Env {
  Variables: {
    /** Authenticated user's ID */
    userId?: string;
    /** Full user object */
    user?: AuthUser;
    /** User's roles (convenience copy from user.roles) */
    roles?: string[];
    /** User's permissions (convenience copy from user.permissions) */
    permissions?: string[];
    /** Type of authentication that was used */
    authType?: AuthType;
  };
}

// ============================================================================
// JWT Configuration
// ============================================================================

/**
 * Supported JWT signing algorithms.
 */
export const JWT_ALGORITHMS = [
  'HS256',
  'HS384',
  'HS512',
  'RS256',
  'RS384',
  'RS512',
  'ES256',
  'ES384',
  'ES512',
] as const;

export type JWTAlgorithm = (typeof JWT_ALGORITHMS)[number];

/**
 * Zod schema for validating JWT claims at runtime — the single source of truth
 * for {@link JWTClaims} / {@link ValidatedJWTClaims}.
 *
 * Standard registered claims are validated against their RFC 7519 types. The
 * common identity claims read by the default user extractor (`email`, `role`,
 * `roles`, `permissions`, `metadata`) are typed but lenient — `roles` /
 * `permissions` accept either a single string or an array so real-world tokens
 * that use either shape are not rejected. `.passthrough()` keeps any additional
 * custom claims, accessible via the `JWTClaims` index signature.
 *
 * @example
 * ```ts
 * import { JWTClaimsSchema } from 'hono-crud/auth';
 *
 * // Parse and validate claims
 * const result = JWTClaimsSchema.safeParse(decodedPayload);
 * if (!result.success) {
 *   throw new UnauthorizedException('Invalid token payload');
 * }
 * const claims = result.data;
 * ```
 */
export const JWTClaimsSchema = z
  .object({
    /** Subject (typically user ID) */
    sub: z.string().optional(),
    /** Issuer */
    iss: z.string().optional(),
    /** Audience - can be string or array of strings */
    aud: z.union([z.string(), z.array(z.string())]).optional(),
    /** Expiration time (Unix timestamp) */
    exp: z.number().int().optional(),
    /** Not before time (Unix timestamp) */
    nbf: z.number().int().optional(),
    /** Issued at time (Unix timestamp) */
    iat: z.number().int().optional(),
    /** JWT ID */
    jti: z.string().optional(),
    /** Email claim (read by the default user extractor) */
    email: z.string().optional(),
    /** Single-role claim */
    role: z.string().optional(),
    /** Multi-role claim — a single string or an array of strings */
    roles: z.union([z.array(z.string()), z.string()]).optional(),
    /** Permission claim — a single string or an array of strings */
    permissions: z.union([z.array(z.string()), z.string()]).optional(),
    /** Arbitrary user metadata claim */
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

/**
 * JWT claims validated against {@link JWTClaimsSchema}.
 */
export type ValidatedJWTClaims = z.infer<typeof JWTClaimsSchema>;

/**
 * Standard + common JWT claims.
 *
 * Derived from {@link JWTClaimsSchema} (so the type and the runtime validator
 * cannot drift), intersected with an index signature that preserves access to
 * arbitrary custom claims kept by the schema's `.passthrough()`.
 */
export type JWTClaims = ValidatedJWTClaims & { [key: string]: unknown };

/**
 * Validates JWT claims using the Zod schema.
 * Throws an error with details if validation fails.
 *
 * @param claims - The claims object to validate
 * @returns The validated claims
 * @throws Error with validation details if invalid
 *
 * @example
 * ```ts
 * try {
 *   const validated = parseJWTClaims(decodedPayload);
 *   console.log('Subject:', validated.sub);
 * } catch (e) {
 *   console.error('Invalid claims:', e.message);
 * }
 * ```
 */
export function parseJWTClaims(claims: unknown): ValidatedJWTClaims {
  return JWTClaimsSchema.parse(claims);
}

/**
 * Safely validates JWT claims using the Zod schema.
 * Returns a result object instead of throwing.
 *
 * @param claims - The claims object to validate
 * @returns A SafeParseResult with success status and data or error
 *
 * @example
 * ```ts
 * const result = safeParseJWTClaims(decodedPayload);
 * if (result.success) {
 *   console.log('Subject:', result.data.sub);
 * } else {
 *   console.error('Validation errors:', result.error.issues);
 * }
 * ```
 */
export function safeParseJWTClaims(claims: unknown): z.ZodSafeParseResult<ValidatedJWTClaims> {
  return JWTClaimsSchema.safeParse(claims);
}

/**
 * Configuration for JWT authentication middleware.
 */
export interface JWTConfig {
  /**
   * Secret key for HMAC algorithms (HS256, HS384, HS512).
   * For RSA/ECDSA, provide the public key.
   */
  secret: string | CryptoKey;

  /**
   * Algorithm used for signing.
   * @default 'HS256'
   */
  algorithm?: JWTAlgorithm;

  /**
   * Expected issuer claim (iss).
   * If provided, tokens with different issuers are rejected.
   */
  issuer?: string;

  /**
   * Expected audience claim (aud).
   * If provided, tokens must include this audience.
   */
  audience?: string | string[];

  /**
   * Clock tolerance in seconds for exp/nbf validation.
   * @default 0
   */
  clockToleranceSeconds?: number;

  /**
   * Custom function to extract user info from JWT claims.
   * @default Extracts sub as id, and copies email, roles, permissions
   */
  extractUser?: (claims: JWTClaims) => AuthUser;

  /**
   * Custom function to extract the token from the request.
   * @default Extracts from Authorization: Bearer <token> header
   */
  extractToken?: (ctx: Context) => string | null;
}

// ============================================================================
// API Key Configuration
// ============================================================================

/**
 * Entry stored for an API key.
 */
export interface APIKeyEntry {
  /** Unique ID of this API key */
  id: string;
  /** Hash of the API key (never store raw keys) */
  keyHash: string;
  /** User ID this key belongs to */
  userId: string;
  /** Display name for this key */
  name?: string;
  /** User's roles when using this key */
  roles?: string[];
  /** User's permissions when using this key */
  permissions?: string[];
  /** When this key expires (null = never) */
  expiresAt?: Date | null;
  /** Whether this key is active */
  active: boolean;
  /** When this key was created */
  createdAt: Date;
  /** When this key was last used */
  lastUsedAt?: Date;
  /** Additional metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Result of looking up an API key.
 */
export type APIKeyLookupResult = APIKeyEntry | null;

/**
 * Storage backend for API keys. Implement this to plug in a custom
 * persistence layer (Redis, D1, Postgres, …).
 */
export interface APIKeyStorage {
  /** Persist an API key entry. */
  store(entry: APIKeyEntry): Promise<void>;
  /** Look up an entry by its SHA-256 hash. */
  lookup(keyHash: string): Promise<APIKeyLookupResult>;
  /** Look up an entry by its id. */
  getById(id: string): Promise<APIKeyLookupResult>;
  /** Get all entries belonging to a user. */
  getByUserId(userId: string): Promise<APIKeyEntry[]>;
  /** Mark an entry inactive. Returns true if the entry existed. */
  revoke(id: string): Promise<boolean>;
  /** Permanently remove an entry. Returns true if the entry existed. */
  delete(id: string): Promise<boolean>;
  /** Update the lastUsedAt timestamp for an entry. */
  updateLastUsed(id: string): Promise<void>;
  /** Release resources (timers, connections). Optional, edge-safe. */
  destroy?(): void;
}

/**
 * Configuration for API key authentication middleware.
 */
export interface APIKeyConfig {
  /**
   * Header name to extract API key from.
   * @default 'X-API-Key'
   */
  headerName?: string;

  /**
   * Query parameter name to extract API key from (fallback).
   * Set to null to disable query parameter extraction.
   * @default null
   */
  queryParam?: string | null;

  /**
   * API key storage backend. When provided, the middleware calls
   * `storage.lookup()` / `storage.updateLastUsed()`. Resolved through the
   * global registry (explicit > context apiKeyStorage > global) when omitted.
   */
  storage?: APIKeyStorage;

  /**
   * Function to look up an API key by its hash.
   * Return null if the key is not found.
   *
   * Convenience overload: takes priority over `storage`. One of `lookupKey` /
   * `storage` (or a configured global apiKeyStorage) must resolve.
   */
  lookupKey?: (keyHash: string) => Promise<APIKeyLookupResult> | APIKeyLookupResult;

  /**
   * Function to hash an API key.
   * @default SHA-256 hash
   */
  hashKey?: (key: string) => Promise<string> | string;

  /**
   * Function to update last used timestamp (fire-and-forget).
   * Called after successful authentication.
   */
  updateLastUsed?: (keyId: string) => void | Promise<void>;

  /**
   * Custom function to extract user info from API key entry.
   * @default Uses userId, roles, permissions, and metadata from entry
   */
  extractUser?: (entry: APIKeyEntry) => AuthUser;
}

// ============================================================================
// Combined Auth Configuration
// ============================================================================

/**
 * Path matching pattern.
 * Supports:
 * - Exact paths: '/health'
 * - Wildcards: '/docs/*', '/public/**'
 * - Regex: /^\/api\/v[0-9]+\//
 *
 * Canonical definition lives in `utils/path-match.ts`; re-exported here so
 * auth consumers keep importing it from this module.
 */
export type { PathPattern };

/**
 * Configuration for combined authentication middleware.
 */
export interface AuthConfig {
  /**
   * JWT authentication configuration.
   * If not provided, JWT auth is disabled.
   */
  jwt?: JWTConfig;

  /**
   * API key authentication configuration.
   * If not provided, API key auth is disabled.
   */
  apiKey?: APIKeyConfig;

  /**
   * Whether authentication is required.
   * If false, unauthenticated requests are allowed but user info is still
   * extracted if present.
   * @default true
   */
  requireAuth?: boolean;

  /**
   * Paths excluded from authentication entirely.
   * These paths won't have any auth processing.
   * @default []
   */
  excludePaths?: PathPattern[];

  /**
   * Custom error message for unauthorized requests.
   * @default 'Unauthorized'
   */
  errorMessage?: string;

  /**
   * Try authentication methods in order.
   * @default ['jwt', 'api-key']
   */
  authOrder?: AuthType[];
}

// ============================================================================
// Guard Types
// ============================================================================

/**
 * Custom authorization check function.
 * Return true to allow access, false to deny.
 */
export type AuthorizationCheck<E extends AuthEnv = AuthEnv> = (
  user: AuthUser,
  ctx: Context<E>,
) => boolean | Promise<boolean>;

/**
 * Function to extract owner ID from a request.
 * Used for ownership-based authorization.
 *
 * Returning `undefined` (no owner could be resolved, e.g. a missing path
 * param: `ctx.req.param('id')` is `string | undefined` on an untyped path)
 * never matches the user, so the ownership check fails.
 */
export type OwnershipExtractor<E extends AuthEnv = AuthEnv> = (
  ctx: Context<E>,
) => string | undefined | Promise<string | undefined>;

/**
 * A guard is a middleware that checks authorization.
 */
export type Guard<E extends AuthEnv = AuthEnv> = MiddlewareHandler<E>;

// ============================================================================
// Endpoint Auth Configuration
// ============================================================================

/**
 * Authentication requirements for an endpoint.
 */
export interface EndpointAuthConfig {
  /**
   * Whether this endpoint requires authentication.
   * @default true
   */
  requiresAuth?: boolean;

  /**
   * Required roles (user must have at least one).
   */
  requiredRoles?: string[];

  /**
   * Required permissions (user must have all).
   */
  requiredPermissions?: string[];

  /**
   * Whether all roles are required (AND logic) vs any role (OR logic).
   * @default false (OR logic)
   */
  requireAllRoles?: boolean;

  /**
   * Custom authorization check.
   */
  authorize?: AuthorizationCheck;
}

// ============================================================================
// Approval (Human-in-the-Loop deferred execution)
// ============================================================================

/**
 * Origins of an action that triggered an approval request. Single source of
 * truth for both the `ActionSource` union and the `PendingActionSchema`
 * validator.
 */
export const ACTION_SOURCES = [
  'http',
  'agent-mcp',
  'agent-code-mode',
  'workflow',
  'job',
  'system',
] as const;

/**
 * Origin of an action that triggered an approval request. Distinguishes
 * "human user via HTTP" from "agent acting on behalf of a user via MCP",
 * etc., so audit logs and approver UIs can render the right context.
 */
export type ActionSource = (typeof ACTION_SOURCES)[number];

/**
 * Lifecycle states of a pending action. Single source of truth for both the
 * `PendingActionStatus` union and the `PendingActionSchema` validator.
 */
export const PENDING_ACTION_STATUSES = ['pending', 'approved', 'rejected', 'expired'] as const;

/**
 * Lifecycle state of a pending action.
 */
export type PendingActionStatus = (typeof PENDING_ACTION_STATUSES)[number];

/**
 * A deferred-execution record written by `requireApproval(...)` on the
 * first call. The middleware looks it up on the resume call (when the
 * client re-invokes the same handler with `body[resumeMarker] = id`),
 * verifies status === 'approved' AND not expired, then replays the
 * original `input` into the handler.
 *
 * Carries full actor identity so audit logs can distinguish human vs.
 * agent vs. agent-on-behalf-of-user.
 */
/**
 * Zod schema for `PendingAction`. Use this in storage adapters to
 * validate rows read from durable backends (Postgres / D1 / Durable
 * Object) — protects against schema drift between adapter versions.
 *
 * The TypeScript `PendingAction` type below is **derived from this
 * schema** (`z.infer<typeof PendingActionSchema>`) so the schema is
 * the single source of truth: you can't add a field to the interface
 * without also adding it to the validator (and vice versa).
 */
export const PendingActionSchema = z.object({
  /** Unique ID, UUID v4 (Web Crypto). */
  id: z.string(),
  /** Tenant scope, when the request was tenant-scoped. */
  tenantId: z.string().optional(),
  /** Organization scope. */
  organizationId: z.string().optional(),
  /** Convenience copy of `actorUserId`. */
  userId: z.string().optional(),
  /** The human user who *initiated* the action (or null for system). */
  actorUserId: z.string().optional(),
  /** When an agent runs on behalf of a user, the user it represents. */
  onBehalfOfUserId: z.string().optional(),
  /** Identifier of the agent that produced the action, when applicable. */
  agentId: z.string().optional(),
  /** Identifier of the agent-run / conversation, when applicable. */
  agentRunId: z.string().optional(),
  /** MCP tool-call identifier, when the action came through MCP. */
  toolCallId: z.string().optional(),
  /** Origin of the action (HTTP, agent, workflow, …). */
  source: z.enum(ACTION_SOURCES),
  /** Endpoint or tool name being approved. */
  toolName: z.string(),
  /** Original request input — varies per tool, replayed verbatim on resume. */
  input: z.unknown(),
  /** Lifecycle state. */
  status: z.enum(PENDING_ACTION_STATUSES),
  /** ISO 8601 — when the request was logged. */
  createdAt: z.iso.datetime(),
  /** ISO 8601 — when the request expires. After this it should not be replayed. */
  expiresAt: z.iso.datetime(),
  /** Reason shown to the approver. */
  reason: z.string(),
  /** Identifier of the user who approved (if any). */
  approvedBy: z.string().optional(),
  /** ISO 8601 — when the action was approved. */
  approvedAt: z.iso.datetime().optional(),
  /** Identifier of the user who rejected (if any). */
  rejectedBy: z.string().optional(),
  /** Reason given for rejection. */
  rejectedReason: z.string().optional(),
});

export type PendingAction = z.infer<typeof PendingActionSchema>;

/**
 * Pluggable storage interface for pending actions. Ship a Memory backend
 * for prototyping; downstream consumers provide their own
 * Postgres / D1 / Durable Object backed implementation.
 */
export interface ApprovalStorage {
  /** Persist a freshly-created PendingAction. */
  create(action: PendingAction): Promise<void>;
  /** Look up a PendingAction by id. Returns null if missing OR expired. */
  get(actionId: string): Promise<PendingAction | null>;
  /** Mark approved. Throws / rejects if the action is missing or terminal. */
  approve(actionId: string, by: string): Promise<void>;
  /** Mark rejected with a reason. */
  reject(actionId: string, by: string, reason: string): Promise<void>;
}

/**
 * Configuration for `requireApproval(...)`.
 */
export interface ApprovalConfig {
  /** Reason text shown to the approver in the inbox UI. */
  reason: string;
  /** ISO 8601 duration string (e.g. `'P1D'`, `'PT2H'`). @default 'P1D' */
  expiresAfter?: string;
  /**
   * Storage backend. Optional — resolution happens per request with the
   * standard priority chain: this explicit instance > context
   * (`createStorageMiddleware({ approvalStorage })`) > global
   * (`setApprovalStorage()`). When nothing resolves, the lib lazily
   * materializes a process-local `MemoryApprovalStorage` default so
   * single-server POCs and tutorials work zero-config. **First use of the
   * default emits a one-time warning via `getLogger()`** to surface the fact
   * that pending actions live in process memory and won't survive a restart
   * or load-balancer hop. For production multi-instance deployments, provide
   * a durable `ApprovalStorage` (Postgres, D1, Durable Objects, etc.).
   */
  storage?: ApprovalStorage;
  /**
   * Body field whose presence flags a resume call. The value is the
   * actionId to look up. @default '_resume_'
   */
  resumeMarker?: string;
  /**
   * Optional human-readable name for the action (defaults to the request
   * method + path). Surfaces on `PendingAction.toolName`.
   */
  toolName?: string;
}
