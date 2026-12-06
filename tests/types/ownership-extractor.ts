/**
 * Compile-time assertions for ownership guards.
 *
 * Checked by `pnpm run typecheck:types` (tsc only — never executed). Since
 * hono 4.12, `c.req.param(key)` on a context with no typed path is
 * `string | undefined`; the documented one-liner must keep compiling.
 */
import { Hono } from 'hono';
import type { AuthEnv } from 'hono-crud/auth';
import { requireOwnership, requireOwnershipOrRole } from 'hono-crud/auth';

const app = new Hono<AuthEnv>();

app.use('/users/:id/*', requireOwnership((ctx) => ctx.req.param('id')));
app.use('/posts/:id/*', requireOwnershipOrRole((ctx) => ctx.req.param('id'), 'admin'));
app.use(
  '/notes/:id/*',
  requireOwnership(async (ctx) => {
    const id = ctx.req.param('id');
    return id ? `owner-of-${id}` : undefined;
  }),
);

// @ts-expect-error an owner id is a string, not a number
requireOwnership(() => 42);
