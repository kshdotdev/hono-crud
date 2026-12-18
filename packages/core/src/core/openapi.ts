import {
  createRoute,
  type OpenAPIGeneratorConfigure,
  OpenAPIHono,
  type OpenAPIObjectConfigure,
} from '@hono/zod-openapi';
import type { Context, Env, Hono, MiddlewareHandler } from 'hono';
import type { BlankSchema, Schema } from 'hono/types';
import { openApiValidationHook, toOpenApiPath } from '../openapi/utils';
import { ApiException } from './exceptions';
import { instanceModel, resolveInstanceSchemaTags } from './generate-endpoint-class';
import {
  applyDefaultOperationId,
  type CrudRouteHint,
  type OperationIdContext,
  type OperationIdsOption,
} from './operation-id';
import { declareBasePathParams } from './path-params';
import type { OpenAPIRoute } from './route';
import { isRouteClass, jsonResponse } from './route';
import type { RouteClassEntry } from './rpc-types';
import { type OpenAPIRouteSchema, readResponseEnvelope } from './types';

export interface OpenAPIConfig {
  openapi?: string;
  info: {
    title: string;
    version: string;
    description?: string;
  };
  servers?: Array<{ url: string; description?: string }>;
  security?: Array<Record<string, string[]>>;
}

export interface RouterOptions {
  openapi_url?: string;
  /**
   * Default `operationId` generation for `registerCrud` routes
   * (`listComments`, `getComment`, `listNoteComments`, ...). On by default;
   * `false` emits no default, so only explicit `schema.operationId`s appear;
   * a function replaces the built-in naming. An explicit `schema.operationId`
   * always wins. See `core/operation-id.ts` for the naming rules.
   */
  operationIds?: OperationIdsOption;
}

type RouteMethod = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'options' | 'head';

const ROUTE_METHODS: readonly RouteMethod[] = [
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'options',
  'head',
];

// Type for OpenAPIRoute constructor - uses base types since we instantiate dynamically
type OpenAPIRouteConstructor = new () => OpenAPIRoute<Env>;

/**
 * Type for any class that extends OpenAPIRoute.
 * This uses a duck-typed approach to allow subclasses with different generic
 * parameters. `setContext` takes `never` on purpose: it is the one parameter
 * type every `Context<E>` is assignable to, so a route class written against
 * a custom `Env` (bindings + variables) registers on the matching app without
 * the constraint pinning it to the default `Env`.
 */
type OpenAPIRouteClass = new () => {
  getSchema(): OpenAPIRouteSchema;
  handle(): Promise<Response>;
  setContext(ctx: never): void;
};

/**
 * Per-route registration data. The `routeClass` reference is what
 * `buildPerTenantOpenApi(...)` needs to re-instantiate the route under a
 * synthetic tenant context and re-emit per-tenant OpenAPI.
 */
export interface RegisteredRoute {
  method: RouteMethod;
  path: string;
  schema: OpenAPIRouteSchema;
  routeClass: OpenAPIRouteClass;
  /** Set for routes registered by `registerCrud`: the slot and base path. */
  crud?: CrudRouteHint;
}

/**
 * Maps a `fromHono` app to the `HonoOpenAPIHandler` that powers it, so
 * `registerCrud(app, ...)` and `buildPerTenantOpenApi(app, ctx)` can locate
 * the handler (and its registered routes) without requiring callers to
 * thread the handler reference through their app construction.
 *
 * Keyed by `WeakKey` (any object) because `HonoOpenAPIApp<E>` varies in
 * `E` and TS rejects covariant narrowing of the app reference; the map
 * itself is opaque storage so the lack of generic propagation is fine.
 */
const HANDLER_REGISTRY: WeakMap<WeakKey, HonoOpenAPIHandler<Env>> = new WeakMap();

/**
 * Look up the `HonoOpenAPIHandler` associated with a `fromHono` app. Internal
 * helper for `registerCrud` and `buildPerTenantOpenApi`. Returns `undefined`
 * for any app not set up by `fromHono(...)`.
 */
export function getHandlerForApp<E extends Env = Env>(
  app: HonoOpenAPIApp<E>,
): HonoOpenAPIHandler<Env> | undefined {
  return HANDLER_REGISTRY.get(app);
}

/**
 * Class-route registration signatures for one HTTP verb. Each call folds the
 * route's schema entry (derived from the class's `schema` property, see
 * `rpc-types.ts`) into the app's accumulated `Schema` generic, so
 * `hc<typeof app>` sees the route exactly like a natively registered one.
 */
type ClassRouteVerb<
  M extends RouteMethod,
  E extends Env,
  S extends Schema,
  BasePath extends string,
> = {
  /** Register a route with an OpenAPIRoute class. */
  <P extends string, C extends OpenAPIRouteClass>(
    path: P,
    RouteClass: C,
  ): HonoOpenAPIApp<E, S & RouteClassEntry<M, P, BasePath, C>, BasePath>;
  /** Register a route with middleware followed by an OpenAPIRoute class. */
  <P extends string, C extends OpenAPIRouteClass>(
    path: P,
    ...handlers: [...MiddlewareHandler<E>[], C]
  ): HonoOpenAPIApp<E, S & RouteClassEntry<M, P, BasePath, C>, BasePath>;
};

/**
 * Type for the app `fromHono` returns, which accepts both regular handlers and OpenAPIRoute classes.
 * This extends OpenAPIHono with overloads for class-based routing.
 *
 * `S` is the accumulated route schema: it grows with every class route and
 * every `registerCrud(...)` call, which is what makes `hc<typeof app>` work.
 * Hono's own verb overloads (plain handlers) are matched first and return
 * Hono's type, so register class routes / CRUD resources before plain
 * handlers when chaining, or keep them in separate statements.
 */
export type HonoOpenAPIApp<
  E extends Env = Env,
  S extends Schema = BlankSchema,
  BasePath extends string = '/',
> = OpenAPIHono<E, S, BasePath> & {
  get: ClassRouteVerb<'get', E, S, BasePath>;
  post: ClassRouteVerb<'post', E, S, BasePath>;
  put: ClassRouteVerb<'put', E, S, BasePath>;
  patch: ClassRouteVerb<'patch', E, S, BasePath>;
  delete: ClassRouteVerb<'delete', E, S, BasePath>;
  options: ClassRouteVerb<'options', E, S, BasePath>;
  head: ClassRouteVerb<'head', E, S, BasePath>;
  /**
   * Set up OpenAPI documentation endpoint.
   */
  doc(path: string, config: OpenAPIConfig): void;
};

/**
 * Handler for OpenAPI routes with Hono.
 */
export class HonoOpenAPIHandler<E extends Env = Env> {
  private app: OpenAPIHono<E>;
  private options: RouterOptions;
  /** zod-openapi's own `doc`, kept because `fromHono` replaces `app.doc`. */
  private nativeDoc: OpenAPIHono<E>['doc'];
  protected routes: Map<string, RegisteredRoute> = new Map();
  /** operationId → the route that holds it, and whether it was generated. */
  private operationIds: Map<string, { routeKey: string; generated: boolean }> = new Map();

  constructor(app: OpenAPIHono<E>, options: RouterOptions = {}) {
    this.app = app;
    this.nativeDoc = app.doc.bind(app);
    this.options = {
      openapi_url: '/openapi.json',
      ...options,
    };
  }

  /**
   * A copy of the options in effect. An app returned by `basePath()` starts
   * from them.
   *
   * @internal
   */
  getOptions(): RouterOptions {
    return { ...this.options };
  }

  /**
   * Applies the options of a later `fromHono(app, options)` call on the same
   * app, on top of the current ones. An option left `undefined` keeps its
   * current value. `operationIds` can only change while no class route is
   * registered: after that, ids were already claimed under the current
   * naming, so a different value fails at setup. A naming function is
   * compared by identity.
   *
   * @internal
   */
  updateOptions(options: RouterOptions): void {
    const next: RouterOptions = { ...this.options };
    for (const key of Object.keys(options) as (keyof RouterOptions)[]) {
      if (options[key] !== undefined) Object.assign(next, { [key]: options[key] });
    }
    if (next.operationIds !== this.options.operationIds && this.routes.size > 0) {
      throw new Error(
        "fromHono(): `operationIds` can't change once the app has class routes. " +
          'Pass it to the first fromHono() call for this app.',
      );
    }
    this.options = next;
  }

  /**
   * Registers an OpenAPIRoute class as a route. `crud` is passed by
   * `registerCrud` so the route gets a default `operationId`.
   */
  registerRoute(
    method: RouteMethod,
    path: string,
    RouteClass: typeof OpenAPIRoute,
    middlewares: MiddlewareHandler<E>[] = [],
    crud?: CrudRouteHint,
  ): void {
    const routeKey = `${method.toUpperCase()} ${path}`;

    // Create instance to get schema
    const RouteConstructor = RouteClass as unknown as OpenAPIRouteConstructor;
    const instance = new RouteConstructor();
    // Single registration-time choke point for OpenAPI `tags` defaulting: when
    // the endpoint declared no `schema.tags`, inherit the model group
    // (`tag` ?? `tableName`) read structurally from `_meta`. Applies to EVERY
    // endpoint style — factory, sugar, hand-written class — so `Model.tag` is
    // declared once and honored everywhere; an explicit `schema.tags` still
    // wins, and instances with no `_meta` pass through untouched. Doc-only:
    // the validation path (`getValidatedData`) is unaffected.
    const tagged = resolveInstanceSchemaTags(instance);
    // `crud` comes only from `registerCrud`, whose routes use the CRUD verbs.
    const named = crud
      ? applyDefaultOperationId(
          tagged,
          { ...crud, method: method as OperationIdContext['method'], path },
          instanceModel(instance),
          this.options.operationIds,
        )
      : tagged;
    // Any id the endpoint didn't set explicitly was generated (default or naming function).
    this.claimOperationId(routeKey, named.operationId, tagged.operationId === undefined);
    const schema = crud ? declareBasePathParams(named, crud.basePath) : named;

    this.routes.set(routeKey, {
      method,
      path,
      schema,
      routeClass: RouteClass as unknown as OpenAPIRouteClass,
      crud,
    });

    // Create the zod-openapi route config
    const routeConfig = createRoute({
      method,
      path: toOpenApiPath(path),
      ...schema,
      responses: schema.responses || {
        200: {
          description: 'Success',
          content: {
            'application/json': {
              schema: { type: 'object' },
            },
          },
        },
      },
    });

    // Apply middleware for this specific path+method before route handler.
    // NOTE: `app.use(...)` uses Hono's `:id` route-syntax, NOT the OpenAPI
    // `{id}` form produced by `toOpenApiPath`. Passing the converted form
    // here results in middleware that never matches dynamic-segment routes
    // (e.g. `/widgets/:id`) — the literal `{id}` segment never appears in
    // an actual request. Use the raw path so `:id` matches at runtime.
    if (middlewares.length > 0) {
      for (const mw of middlewares) {
        this.app.use(path, async (c, next) => {
          // Only apply middleware if the HTTP method matches
          if (c.req.method.toLowerCase() === method) {
            return mw(c as Context<E>, next);
          }
          await next();
        });
      }
    }

    // Register with OpenAPIHono
    this.app.openapi(routeConfig, async (c) => {
      const routeInstance = new RouteConstructor();
      // Cast through unknown required: route instances are dynamically created
      // and their Env type may differ from the handler's generic E parameter
      routeInstance.setContext(c as unknown as Context<Env>);

      try {
        const response = await routeInstance.handle();
        return response;
      } catch (error) {
        if (error instanceof ApiException) {
          // Compose the per-route `responseEnvelope` (set by
          // `registerCrud(...)` via the envelope-stash middleware) with
          // the structured `{ code, message, details? }` object built by
          // `ApiException.toJSON()`. This keeps the per-resource shape
          // override observable even when the endpoint short-circuits
          // before reaching `app.onError`.
          const body = error.toJSON();
          const envelope = readResponseEnvelope(c);
          if (envelope) {
            return jsonResponse(c, envelope.error(body.error), error.status);
          }
          return jsonResponse(c, body, error.status);
        }
        throw error;
      }
    });
  }

  /**
   * Fail at setup when a generated `operationId` duplicates another one in
   * this app — the OpenAPI spec requires ids to be unique, and generators
   * either reject the doc or suffix the name by registration order.
   * Duplicates between two explicit ids are left alone, as before defaults.
   */
  private claimOperationId(routeKey: string, id: string | undefined, generated: boolean): void {
    if (id === undefined) return;
    const holder = this.operationIds.get(id);
    if (!holder) {
      this.operationIds.set(id, { routeKey, generated });
      return;
    }
    if (holder.routeKey === routeKey || !(holder.generated || generated)) return;
    const fix =
      'Set `schema.operationId` on one of the endpoints, or pass `operationIds: false` to fromHono().';
    throw new Error(
      `fromHono(): operationId "${id}" is used by both ${holder.routeKey} and ${routeKey}. ${fix}`,
    );
  }

  /**
   * Sets up the OpenAPI documentation endpoints.
   * Falls back to `options.openapi_url` when no path is provided.
   * @param path - The path to serve the OpenAPI JSON at
   * @param config - OpenAPI configuration; `openapi` defaults to 3.1.0. A
   *   function is zod-openapi's own form, which builds the config per request.
   * @param generator - zod-openapi generator options, passed through
   */
  setupDocs(
    path: string | undefined,
    config: OpenAPIConfig | OpenAPIObjectConfigure<E, string>,
    generator?: OpenAPIGeneratorConfigure<E, string>,
  ): void {
    const docPath = path ?? this.options.openapi_url ?? '/openapi.json';
    const configure =
      typeof config === 'function' ? config : { ...config, openapi: config.openapi || '3.1.0' };
    // OpenAPI JSON endpoint
    this.nativeDoc(docPath, configure, generator);
  }

  getApp(): OpenAPIHono<E> {
    return this.app;
  }

  /**
   * Returns the routes registered with this handler. `buildPerTenantOpenApi`
   * uses this to walk every route and re-emit the OpenAPI document under a
   * specific tenant context.
   */
  getRegisteredRoutes(): ReadonlyMap<string, RegisteredRoute> {
    return this.routes;
  }

  /**
   * Converts Express-style paths (`:id`) to OpenAPI-style paths (`{id}`).
   * Delegates to the canonical `toOpenApiPath` free function in
   * `openapi/utils.ts`; kept as a method so `buildPerTenantOpenApi` can
   * produce identical OpenAPI paths from a handler reference.
   */
  toOpenApiPath(path: string): string {
    return toOpenApiPath(path);
  }
}

/**
 * Sets up an `OpenAPIHono` app so that its verbs also take `OpenAPIRoute`
 * classes, and returns it.
 *
 * The app you pass is modified in place and is the app you get back
 * (`fromHono(app) === app`). It stays a real `OpenAPIHono`, so it mounts and
 * chains like one: `parent.route('/api', app)` works whatever the parent is,
 * and `app.basePath('/v1')` returns an app set up the same way, under the
 * options `app` has at that point, with its own routes, ids and OpenAPI
 * document. `basePath()` is still typed as returning `OpenAPIHono`, so write
 * `fromHono(app.basePath('/v1'))` to get that app with the class-route
 * overloads.
 *
 * Calling `fromHono` again on an app it already set up returns that app
 * rather than wrapping it twice. Options passed on a later call apply on top
 * of the current ones, and an option left `undefined` keeps its value;
 * `operationIds` can only change while the app has no class routes, and a
 * different value throws once it has.
 *
 * Middleware should be applied directly to the app using `app.use()`.
 *
 * Passing a plain `Hono` is deprecated: it cannot be adopted (class routes
 * need `OpenAPIHono.openapi`), so a fresh `OpenAPIHono` is created in its
 * place. If the plain instance already carries registrations (`.use()`
 * middleware or routes) `fromHono` throws at setup time rather than
 * silently dropping them.
 *
 * Installs the canonical validation hook (`openApiValidationHook`) as the
 * app's `defaultHook` when none is set, so request-schema failures emit the
 * canonical 400 `VALIDATION_ERROR` envelope. To override, pass a
 * pre-configured `new OpenAPIHono({ defaultHook })` — a user-supplied hook
 * always wins. Note: routes registered on a pre-configured `OpenAPIHono`
 * *before* calling `fromHono` keep whatever hook they captured at
 * registration time.
 *
 * @example
 * ```ts
 * import { OpenAPIHono } from '@hono/zod-openapi';
 * import { fromHono } from 'hono-crud';
 * import { multiTenant } from 'hono-crud/multi-tenant';
 *
 * const app = fromHono(new OpenAPIHono());
 *
 * // Apply middleware directly to the app
 * app.use('/*', multiTenant());
 *
 * // Register routes
 * app.post('/users', UserCreate);
 * app.get('/users', UserList);
 * ```
 */
export function fromHono<E extends Env = Env>(): HonoOpenAPIApp<E, BlankSchema, '/'>;
export function fromHono<E extends Env, S extends Schema, BasePath extends string>(
  router: OpenAPIHono<E, S, BasePath>,
  options?: RouterOptions,
): HonoOpenAPIApp<E, S, BasePath>;
/**
 * @deprecated Pass an `OpenAPIHono` (`new OpenAPIHono<Env>()`). A plain `Hono`
 * cannot be adopted, so a fresh `OpenAPIHono` replaces it; anything already
 * registered on it throws at setup time.
 */
export function fromHono<E extends Env, S extends Schema, BasePath extends string>(
  router: Hono<E, S, BasePath>,
  options?: RouterOptions,
): HonoOpenAPIApp<E, S, BasePath>;
export function fromHono<E extends Env = Env>(
  router: Hono<E, Schema, string> | OpenAPIHono<E, Schema, string> = new OpenAPIHono<E>(),
  options: RouterOptions = {},
): HonoOpenAPIApp<E, Schema, string> {
  // Use the router directly if it's an OpenAPIHono, otherwise create one.
  // A plain `Hono` cannot be adopted (class routes need `OpenAPIHono.openapi`),
  // so anything already registered on it — `.use()` middleware included —
  // would be silently discarded. Fail loudly at setup time instead.
  const isOpenApiHono = 'openAPIRegistry' in router;
  if (!isOpenApiHono && router.routes.length > 0) {
    const lost = router.routes
      .slice(0, 5)
      .map((route) => `${route.method} ${route.path}`)
      .join(', ');
    const more = router.routes.length > 5 ? ', …' : '';
    const count = `${router.routes.length} registration(s)`;
    const advice =
      'Construct the app with `new OpenAPIHono<Env>()` from `@hono/zod-openapi` and register ' +
      'middleware on it (or on the app returned by fromHono) instead.';
    throw new Error(
      `fromHono(): the plain Hono instance already has ${count} (${lost}${more}) that would be discarded. ${advice}`,
    );
  }
  const app = isOpenApiHono ? (router as OpenAPIHono<E>) : new OpenAPIHono<E>();

  // Already set up: a second call, or an app returned by `basePath()`. One
  // app has one handler, so its routes and operationIds stay in one place.
  const existing = HANDLER_REGISTRY.get(app);
  if (existing) {
    existing.updateOptions(options);
    return app as unknown as HonoOpenAPIApp<E, Schema, string>;
  }

  // Install the canonical validation hook unless the caller pre-configured
  // one (`new OpenAPIHono({ defaultHook })`) — a user-supplied hook always
  // wins. The cast is required because the hook is typed against `Env`.
  app.defaultHook ??= openApiValidationHook as unknown as OpenAPIHono<E>['defaultHook'];

  return setUp(app, options);
}

/** A verb as Hono defines it on each instance; `head` is the one it lacks. */
type NativeVerb = (...args: unknown[]) => unknown;

/**
 * Installs class-route registration on the app itself and records its handler.
 *
 * The app stays a real `OpenAPIHono` instead of a `Proxy` around one: Hono and
 * zod-openapi keep state in private fields (`route()` writes one on the app it
 * mounts, `basePath()` reads them to clone), and a private field access on a
 * Proxy throws. Hono defines its verbs per instance, and zod-openapi its
 * `doc`, so replacing them shadows nothing on a prototype. `use`, `route`,
 * `onError` and the rest need no replacement: they return `this`, which is
 * now this app.
 */
function setUp<E extends Env>(
  app: OpenAPIHono<E>,
  options: RouterOptions,
): HonoOpenAPIApp<E, Schema, string> {
  // Created before `doc` is replaced: the handler keeps zod-openapi's own.
  const handler = new HonoOpenAPIHandler<E>(app, options);
  const natives = app as unknown as Partial<Record<RouteMethod, NativeVerb>>;

  const verb = (method: RouteMethod) => {
    // Undefined for `head`: Hono answers HEAD from the GET route and has no `head()`.
    const native = natives[method];
    return (path: string, ...handlers: unknown[]) => {
      // A route class is the last argument; everything before it is middleware.
      const lastArg = handlers[handlers.length - 1];
      if (isRouteClass(lastArg)) {
        const middlewares = handlers.slice(0, -1) as MiddlewareHandler<E>[];
        handler.registerRoute(method, path, lastArg, middlewares);
        return app;
      }
      if (!native) {
        throw new TypeError(
          `fromHono(): app.${method}() takes an OpenAPIRoute class. Hono has no ${method}() for plain handlers.`,
        );
      }
      // Plain handlers go through Hono's own routing, which returns the app.
      return native.call(app, path, ...handlers);
    };
  };

  const doc = (
    path: string | undefined,
    config: OpenAPIConfig | OpenAPIObjectConfigure<E, string>,
    generator?: OpenAPIGeneratorConfigure<E, string>,
  ) => {
    handler.setupDocs(path, config, generator);
    return app;
  };

  // `basePath()` returns a new app on the same router. Set that one up too,
  // so class routes and `registerCrud` work on it under the same options.
  const nativeBasePath = app.basePath.bind(app);
  const basePath = (path: string) =>
    setUp(nativeBasePath(path) as unknown as OpenAPIHono<E>, handler.getOptions());

  const installed: Record<string, unknown> = { doc, basePath };
  for (const method of ROUTE_METHODS) installed[method] = verb(method);
  Object.assign(app, installed);
  HANDLER_REGISTRY.set(app, handler as unknown as HonoOpenAPIHandler<Env>);
  return app as unknown as HonoOpenAPIApp<E, Schema, string>;
}
