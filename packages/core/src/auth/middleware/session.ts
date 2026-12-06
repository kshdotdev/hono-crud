import type { Context, MiddlewareHandler } from 'hono';
import { CONTEXT_KEYS } from '../../core/context-keys';
import { UnauthorizedException } from '../../core/exceptions';
import { getContextVar, setContextVar } from '../../utils/context';
import { type PathPattern, matchAny } from '../../utils/path-match';
import { setAuthContext } from '../context';
import type { AuthEnv, AuthUser } from '../types';

// ============================================================================
// Session Auth Middleware
// ============================================================================

/**
 * Configuration for {@link createSessionAuthMiddleware}.
 *
 * `S` is the session shape your auth library resolves (better-auth's
 * `auth.$Infer.Session`, a Lucia session, a row from your own table, ...).
 */
export interface SessionAuthConfig<E extends AuthEnv = AuthEnv, S = unknown> {
  /**
   * Resolves the request's session, or `null`/`undefined` when there is none.
   * Skipped when the request is already authenticated. Runs per request, so
   * it can build a request-scoped auth instance from `c.env` (e.g. better-auth
   * over a D1 binding). Errors it throws propagate (a broken session store is
   * a 500, never a silent anonymous request).
   */
  getSession: (c: Context<E>) => Promise<S | null | undefined> | S | null | undefined;
  /** Maps a resolved session to the auth user. `id` is required. */
  toUser: (session: S, c: Context<E>) => Promise<AuthUser> | AuthUser;
  /**
   * When `true` (default), a request without a session is rejected with
   * `UnauthorizedException` (401). When `false`, it continues anonymously
   * with `authType: 'none'`, and guards such as `requireAuthenticated()`
   * decide per route.
   */
  requireAuth?: boolean;
  /** Paths that skip the session lookup entirely (`authType: 'none'`). */
  excludePaths?: PathPattern[];
  /** Message of the 401 when `requireAuth` is on. Default `'Unauthorized'`. */
  errorMessage?: string;
}

/**
 * Creates middleware that authenticates requests with a session resolved by
 * an external auth library and maps it onto hono-crud's auth context
 * (`setAuthContext(c, user, 'session')`): `userId`, `user`, `roles`,
 * `permissions` and `authType` are set, so every guard (`requireRoles`,
 * `requireOwnership`, ...), audit `userId`, owner scoping and policy works.
 *
 * Library-neutral and dependency-free: pass the library's session lookup as
 * `getSession`. A request that is already authenticated (an earlier
 * middleware set `user`) is passed through without a second lookup, so an
 * optional instance on `*` and a required one on a sub-tree compose.
 *
 * @example
 * ```ts
 * // better-auth (admin plugin stores roles as a comma-separated string)
 * app.use('/api/*', createSessionAuthMiddleware({
 *   getSession: (c) => createAuth(c.env).api.getSession({ headers: c.req.raw.headers }),
 *   toUser: ({ user }) => ({
 *     id: user.id,
 *     email: user.email,
 *     roles: (user.role ?? 'user').split(',').map((r) => r.trim()).filter(Boolean),
 *   }),
 * }));
 * ```
 */
export function createSessionAuthMiddleware<E extends AuthEnv = AuthEnv, S = unknown>(
  config: SessionAuthConfig<E, S>,
): MiddlewareHandler<E> {
  const requireAuth = config.requireAuth ?? true;
  const excludePaths = config.excludePaths ?? [];
  const errorMessage = config.errorMessage ?? 'Unauthorized';

  return async (ctx, next) => {
    if (getContextVar(ctx, CONTEXT_KEYS.user) !== undefined) {
      return next();
    }

    if (matchAny(ctx.req.path, excludePaths)) {
      setContextVar(ctx, CONTEXT_KEYS.authType, 'none');
      return next();
    }

    const session = await config.getSession(ctx);
    if (session === null || session === undefined) {
      if (requireAuth) {
        throw new UnauthorizedException(errorMessage);
      }
      setContextVar(ctx, CONTEXT_KEYS.authType, 'none');
      return next();
    }

    const user = await config.toUser(session, ctx);
    setAuthContext(ctx, user, 'session');
    await next();
  };
}
