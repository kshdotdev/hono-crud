/**
 * A `fromHono` app is the `OpenAPIHono` it was given, set up in place, so it
 * mounts and chains wherever a plain one does: `route()` in both directions,
 * `basePath()`, and every method that returns the app.
 */
import { MemoryAdapters } from '@hono-crud/memory';
import { OpenAPIHono } from '@hono/zod-openapi';
import { type Env, Hono } from 'hono';
import {
  type HonoOpenAPIApp,
  OpenAPIRoute,
  type RouterOptions,
  buildPerTenantOpenApi,
  defineEndpoints,
  defineMeta,
  defineModel,
  fromHono,
  registerCrud,
} from 'hono-crud';
import { getHandlerForApp } from 'hono-crud/core/openapi';
import type { BlankSchema } from 'hono/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const CommentModel = defineModel({
  tableName: 'mount_comments',
  schema: z.object({ id: z.string(), noteId: z.string(), body: z.string() }),
  primaryKeys: ['id'],
});
const commentMeta = defineMeta({ model: CommentModel });

function commentEndpoints() {
  return defineEndpoints(
    { meta: commentMeta, create: {}, list: {}, read: {}, update: {}, delete: {} },
    MemoryAdapters,
  );
}

/** A `list` whose explicit id is the one `registerCrud(app, '/comments', …)` generates. */
function clashingList() {
  return defineEndpoints(
    { meta: commentMeta, list: { openapi: { operationId: 'listComments' } } },
    MemoryAdapters,
  );
}

class Ping extends OpenAPIRoute {
  async handle(): Promise<Response> {
    return this.success({ pong: true });
  }
}

class Boom extends OpenAPIRoute {
  async handle(): Promise<Response> {
    throw new Error('boom');
  }
}

const info = { title: 't', version: '1' };

type Operation = { operationId?: string };
type Doc = { paths?: Record<string, Record<string, Operation>> };

/** The document methods, whatever the app's env, schema and base path. */
type Documented = Pick<OpenAPIHono, 'getOpenAPIDocument' | 'getOpenAPI31Document'>;

/** `'GET /comments/{id}'` → operationId, from both the 3.0 and 3.1 generators. */
function operationIds(app: Documented): Record<string, string | undefined> {
  const docs = [
    app.getOpenAPIDocument({ openapi: '3.0.0', info }) as Doc,
    app.getOpenAPI31Document({ openapi: '3.1.0', info }) as Doc,
  ];
  const [v30, v31] = docs.map((doc) => {
    const ids: Record<string, string | undefined> = {};
    for (const [path, item] of Object.entries(doc.paths ?? {})) {
      for (const [method, op] of Object.entries(item)) {
        ids[`${method.toUpperCase()} ${path}`] = op.operationId;
      }
    }
    return ids;
  });
  expect(v30).toEqual(v31);
  return v31;
}

describe('mounting a fromHono app', () => {
  it('mounts on a plain OpenAPIHono, routes and document included', async () => {
    const sub = fromHono(new OpenAPIHono());
    sub.get('/ping', Ping);
    registerCrud(sub, '/comments', { list: commentEndpoints().list });

    const root = new OpenAPIHono();
    expect(root.route('/api', sub)).toBe(root);

    const ping = await root.request('/api/ping');
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ success: true, result: { pong: true } });
    expect((await root.request('/api/comments')).status).toBe(200);
    expect(operationIds(root)).toEqual({
      'GET /api/ping': undefined,
      'GET /api/comments': 'listComments',
    });
    expect(Object.keys(operationIds(root)).sort()).toEqual(['GET /api/comments', 'GET /api/ping']);
  });

  it('mounts on a plain Hono', async () => {
    const sub = fromHono(new OpenAPIHono());
    sub.get('/ping', Ping);

    const root = new Hono().route('/api', sub);

    const ping = await root.request('/api/ping');
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ success: true, result: { pong: true } });
  });

  // As for any Hono sub-app: with no `onError()` of its own, its errors go to
  // the app it is mounted on.
  it("leaves its errors to a plain Hono parent's onError()", async () => {
    const sub = fromHono(new OpenAPIHono());
    sub.get('/boom', Boom);

    const root = new Hono()
      .onError((error, c) => c.json({ handledBy: 'parent', message: error.message }, 503))
      .route('/api', sub);

    const res = await root.request('/api/boom');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ handledBy: 'parent', message: 'boom' });
  });

  it('answers its own errors on a plain Hono parent when it has an onError()', async () => {
    const sub = fromHono(new OpenAPIHono());
    sub.onError((error, c) => c.json({ handledBy: 'sub', message: error.message }, 502));
    sub.get('/boom', Boom);

    const root = new Hono()
      .onError((_error, c) => c.json({ handledBy: 'parent' }, 503))
      .route('/api', sub);

    const res = await root.request('/api/boom');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ handledBy: 'sub', message: 'boom' });
  });

  it('mounts a basePath() app of a fromHono app', async () => {
    const v1 = fromHono(new OpenAPIHono()).basePath('/v1');
    registerCrud(v1, '/comments', { list: commentEndpoints().list });

    const root = new OpenAPIHono().route('/api', v1);

    expect((await root.request('/api/v1/comments')).status).toBe(200);
    expect(operationIds(root)).toEqual({ 'GET /api/v1/comments': 'listComments' });
  });
});

describe('basePath() on a fromHono app', () => {
  // `basePath()` is typed by `OpenAPIHono`, so its result is statically a plain
  // app; the app it returns takes class routes all the same.
  function v1App(options?: RouterOptions) {
    const app = fromHono(new OpenAPIHono(), options);
    return app.basePath('/v1') as HonoOpenAPIApp<Env, BlankSchema, '/v1'>;
  }

  it('registers class routes under the base path', async () => {
    const v1 = v1App();
    expect(v1.get('/ping', Ping)).toBe(v1);

    const ping = await v1.request('/v1/ping');
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ success: true, result: { pong: true } });
    expect((await v1.request('/ping')).status).toBe(404);
    expect(Object.keys(operationIds(v1))).toEqual(['GET /v1/ping']);
  });

  it('registers CRUD resources under the base path, with default operationIds', async () => {
    const v1 = v1App();
    registerCrud(v1, '/comments', commentEndpoints());

    expect((await v1.request('/v1/comments')).status).toBe(200);
    expect((await v1.request('/comments')).status).toBe(404);
    expect(operationIds(v1)).toEqual({
      'POST /v1/comments': 'createComment',
      'GET /v1/comments': 'listComments',
      'GET /v1/comments/{id}': 'getComment',
      'PATCH /v1/comments/{id}': 'updateComment',
      'DELETE /v1/comments/{id}': 'deleteComment',
    });
  });

  it('still fails at setup when a generated id duplicates another id', () => {
    const v1 = v1App();
    registerCrud(v1, '/archived-comments', clashingList());
    expect(() => registerCrud(v1, '/comments', commentEndpoints())).toThrow(
      /operationId "listComments" is used by both GET \/archived-comments and GET \/comments/,
    );
  });

  it('keeps the options of the app it came from', () => {
    const v1 = v1App({ operationIds: false });
    registerCrud(v1, '/comments', commentEndpoints());
    expect(Object.values(operationIds(v1))).toEqual(Array(5).fill(undefined));
  });

  // The README's form: the base path is set first, then the app is set up.
  it('sets up an app that already has a base path', async () => {
    const api = fromHono(new OpenAPIHono().basePath('/api'));
    registerCrud(api, '/comments', { list: commentEndpoints().list });

    expect((await api.request('/api/comments')).status).toBe(200);
    expect(operationIds(api)).toEqual({ 'GET /api/comments': 'listComments' });
  });

  it('chains through a second basePath()', async () => {
    const admin = v1App().basePath('/admin');
    registerCrud(admin, '/comments', { list: commentEndpoints().list });

    expect((await admin.request('/v1/admin/comments')).status).toBe(200);
    expect(operationIds(admin)).toEqual({ 'GET /v1/admin/comments': 'listComments' });
  });

  // Each base path is its own OpenAPI document, so the same id in two of them is no clash.
  it('checks ids per base path, and serves every base path from the app', async () => {
    const app = fromHono(new OpenAPIHono());
    const v1 = app.basePath('/v1');
    const v2 = app.basePath('/v2');
    registerCrud(v1, '/comments', commentEndpoints());
    registerCrud(v2, '/comments', commentEndpoints());

    expect((await app.request('/v1/comments')).status).toBe(200);
    expect((await app.request('/v2/comments')).status).toBe(200);
    expect(operationIds(v1)['GET /v1/comments']).toBe('listComments');
    expect(operationIds(v2)['GET /v2/comments']).toBe('listComments');
  });
});

describe('chaining on a fromHono app', () => {
  it('returns the app from every method that returns the app', () => {
    const app = fromHono(new OpenAPIHono());

    expect(
      app.use('*', async (_c, next) => {
        await next();
      }),
    ).toBe(app);
    expect(app.onError((_error, c) => c.text('error', 500))).toBe(app);
    expect(app.notFound((c) => c.text('not found', 404))).toBe(app);
    expect(app.get('/plain', (c) => c.text('plain'))).toBe(app);
    expect(app.all('/any', (c) => c.text('any'))).toBe(app);
    expect(app.on('GET', '/on', (c) => c.text('on'))).toBe(app);
    expect(app.route('/sub', new Hono())).toBe(app);
    expect(app.get('/ping', Ping)).toBe(app);
  });

  // Hono answers HEAD from the GET route and has no `head()` for plain handlers.
  it('rejects plain handlers on head()', () => {
    const app = fromHono(new OpenAPIHono());
    const head = app.head as unknown as (path: string, handler: () => Response) => unknown;

    expect(() => head('/ping', () => new Response())).toThrow(TypeError);
    expect(() => head('/ping', () => new Response())).toThrow(
      /app\.head\(\) takes an OpenAPIRoute class/,
    );
  });

  it('registers a class route after onError() in the same chain', async () => {
    const app = fromHono(new OpenAPIHono());

    // `onError()` is typed by Hono, which knows nothing of class routes.
    const chained = app.onError((_error, c) => c.text('error', 500)) as typeof app;
    chained.get('/ping', Ping);

    const ping = await app.request('/ping');
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ success: true, result: { pong: true } });
  });
});

describe('fromHono() on an app it already set up', () => {
  it('sets up the OpenAPIHono it is given and returns it', async () => {
    const raw = new OpenAPIHono();
    const app = fromHono(raw);

    expect(app).toBe(raw);
    expect(getHandlerForApp(app)).toBeDefined();

    // The reference the caller kept is the same app.
    registerCrud(raw, '/comments', { list: commentEndpoints().list });
    expect((await app.request('/comments')).status).toBe(200);
  });

  it('returns the same app on a second call, without wrapping it again', () => {
    const raw = new OpenAPIHono();
    const app = fromHono(raw);
    const handler = getHandlerForApp(app);
    const { get, doc, basePath } = app;

    const again = fromHono(raw);

    expect(again).toBe(app);
    expect(getHandlerForApp(again)).toBe(handler);
    expect(again.get).toBe(get);
    expect(again.doc).toBe(doc);
    expect(again.basePath).toBe(basePath);

    again.get('/ping', Ping);
    expect(raw.routes.filter((route) => route.path === '/ping')).toHaveLength(1);
    expect([...(handler?.getRegisteredRoutes().keys() ?? [])]).toEqual(['GET /ping']);
  });

  it('keeps one id check for the app, whichever call registered the route', () => {
    const app = fromHono(new OpenAPIHono());
    const again = fromHono(app);

    registerCrud(app, '/archived-comments', clashingList());
    expect(() => registerCrud(again, '/comments', commentEndpoints())).toThrow(
      /operationId "listComments" is used by both GET \/archived-comments and GET \/comments/,
    );
  });

  it('applies the options of a later call while the app has no class routes', () => {
    const app = fromHono(new OpenAPIHono());
    fromHono(app, { operationIds: false });

    registerCrud(app, '/comments', commentEndpoints());
    expect(Object.values(operationIds(app))).toEqual(Array(5).fill(undefined));
  });

  it('takes its own options for a basePath() app', () => {
    const app = fromHono(new OpenAPIHono());
    const v2 = fromHono(app.basePath('/v2'), {
      operationIds: ({ defaultId }) => defaultId && `v2_${defaultId}`,
    });

    registerCrud(v2, '/comments', { list: commentEndpoints().list });
    expect(operationIds(v2)).toEqual({ 'GET /v2/comments': 'v2_listComments' });
  });

  it('rejects a different operationIds once the app has class routes', () => {
    const naming: RouterOptions = { operationIds: ({ defaultId }) => defaultId };
    const app = fromHono(new OpenAPIHono(), naming);
    app.get('/ping', Ping);

    expect(() => fromHono(app, { operationIds: false })).toThrow(
      /fromHono\(\): `operationIds` can't change once the app has class routes/,
    );
    // A naming function is compared by identity, so an equivalent new one counts as different.
    expect(() => fromHono(app, { operationIds: ({ defaultId }) => defaultId })).toThrow(
      /`operationIds` can't change/,
    );
    expect(fromHono(app)).toBe(app);
    expect(fromHono(app, {})).toBe(app);
    expect(fromHono(app, naming)).toBe(app);
  });

  // An option passed as `undefined` is an option left out.
  it('keeps operationIds off when a later call passes it as undefined', () => {
    const app = fromHono(new OpenAPIHono(), { operationIds: false });
    expect(fromHono(app, { operationIds: undefined })).toBe(app);

    registerCrud(app, '/comments', commentEndpoints());
    expect(Object.values(operationIds(app))).toEqual(Array(5).fill(undefined));
  });

  it('takes an undefined operationIds once the app has class routes', () => {
    const app = fromHono(new OpenAPIHono(), { operationIds: false });
    app.get('/ping', Ping);

    expect(fromHono(app, { operationIds: undefined })).toBe(app);
    expect(fromHono(app, { operationIds: undefined, openapi_url: undefined })).toBe(app);

    registerCrud(app, '/comments', { list: commentEndpoints().list });
    expect(operationIds(app)).toEqual({ 'GET /ping': undefined, 'GET /comments': undefined });
  });

  it('hands out a copy of its options, so they change only through fromHono()', () => {
    const app = fromHono(new OpenAPIHono());
    app.get('/ping', Ping);
    const handler = getHandlerForApp(app);

    const options = handler?.getOptions() ?? {};
    options.operationIds = false;

    expect(handler?.getOptions().operationIds).toBeUndefined();
    registerCrud(app, '/comments', { list: commentEndpoints().list });
    expect(operationIds(app)['GET /comments']).toBe('listComments');
  });

  it('applies later options on top of the current ones', async () => {
    const app = fromHono(new OpenAPIHono(), { operationIds: false });
    app.get('/ping', Ping);

    // `openapi_url` names no route, so it can still change; `operationIds` stays off.
    fromHono(app, { openapi_url: '/spec.json' });
    // Without a path `doc()` falls back to `openapi_url`, which its types don't spell out.
    const doc = app.doc as unknown as (path: undefined, config: { info: typeof info }) => unknown;
    doc(undefined, { info });
    registerCrud(app, '/comments', { list: commentEndpoints().list });

    expect((await app.request('/spec.json')).status).toBe(200);
    expect(operationIds(app)).toEqual({ 'GET /ping': undefined, 'GET /comments': undefined });
  });
});

describe('buildPerTenantOpenApi() on an app with a base path', () => {
  type Paths = { paths?: Record<string, unknown> };
  // `buildPerTenantOpenApi` is typed for an app on `/`; the type of an app with
  // a base path names that path.
  type TenantDocApp = Parameters<typeof buildPerTenantOpenApi>[0];

  /** The paths of the per-tenant document and of the live one, for one OpenAPI version. */
  async function documentPaths(app: Documented, spec: '3.0' | '3.1') {
    const tenant = (await buildPerTenantOpenApi(
      app as unknown as TenantDocApp,
      { tenantId: 't1' },
      { spec },
    )) as Paths;
    const live = (
      spec === '3.0'
        ? app.getOpenAPIDocument({ openapi: '3.0.0', info })
        : app.getOpenAPI31Document({ openapi: '3.1.0', info })
    ) as Paths;
    return {
      tenant: Object.keys(tenant.paths ?? {}).sort(),
      live: Object.keys(live.paths ?? {}).sort(),
    };
  }

  it.each(['3.0', '3.1'] as const)(
    'lists the live paths of fromHono(app).basePath() (OpenAPI %s)',
    async (spec) => {
      const v1 = fromHono(new OpenAPIHono()).basePath('/v1');
      registerCrud(v1, '/comments', commentEndpoints());

      const { tenant, live } = await documentPaths(v1, spec);
      expect(live).toEqual(['/v1/comments', '/v1/comments/{id}']);
      expect(tenant).toEqual(live);
    },
  );

  it.each(['3.0', '3.1'] as const)(
    'lists the live paths of fromHono(app.basePath()) (OpenAPI %s)',
    async (spec) => {
      const api = fromHono(new OpenAPIHono().basePath('/api'));
      registerCrud(api, '/comments', commentEndpoints());

      const { tenant, live } = await documentPaths(api, spec);
      expect(live).toEqual(['/api/comments', '/api/comments/{id}']);
      expect(tenant).toEqual(live);
    },
  );

  it('lists the live paths under a second basePath()', async () => {
    const admin = fromHono(new OpenAPIHono()).basePath('/v1').basePath('/admin');
    registerCrud(admin, '/comments', { list: commentEndpoints().list });

    const { tenant, live } = await documentPaths(admin, '3.1');
    expect(live).toEqual(['/v1/admin/comments']);
    expect(tenant).toEqual(live);
  });

  it('keeps the paths of an app without a base path', async () => {
    const app = fromHono(new OpenAPIHono());
    registerCrud(app, '/comments', { list: commentEndpoints().list });

    const { tenant, live } = await documentPaths(app, '3.1');
    expect(live).toEqual(['/comments']);
    expect(tenant).toEqual(live);
  });
});

describe('doc() on a fromHono app', () => {
  type Served = { openapi: string; info: unknown; servers?: unknown; tags?: unknown };

  it('defaults the OpenAPI version and keeps every field of the config', async () => {
    const app = fromHono(new OpenAPIHono());
    app.doc('/openapi.json', { info });
    app.doc('/tagged.json', { openapi: '3.0.0', info, tags: [{ name: 'comments' }] });

    const plain = (await (await app.request('/openapi.json')).json()) as Served;
    expect(plain.openapi).toBe('3.1.0');
    expect(plain.info).toEqual(info);

    const tagged = (await (await app.request('/tagged.json')).json()) as Served;
    expect(tagged.openapi).toBe('3.0.0');
    expect(tagged.tags).toEqual([{ name: 'comments' }]);
  });

  // The `OpenAPIHono` passed to `fromHono` is the app, so its own `doc()` forms must survive.
  it('keeps the zod-openapi forms: a config function, and chaining', async () => {
    const raw = new OpenAPIHono();
    fromHono(raw);

    const chained = raw.doc('/openapi.json', (c) => ({
      openapi: '3.0.0',
      info,
      servers: [{ url: new URL(c.req.url).origin }],
    }));
    expect(chained).toBe(raw);

    const served = (await (await raw.request('/openapi.json')).json()) as Served;
    expect(served.openapi).toBe('3.0.0');
    expect(served.info).toEqual(info);
    expect(served.servers).toEqual([{ url: 'http://localhost' }]);
  });
});
