import { StreamableHTTPTransport } from '@hono/mcp';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Context, Hono } from 'hono';
import {
  ConfigurationException,
  getRegisteredCrudResources,
  isPathIncluded,
} from 'hono-crud/internal';
import { type ResolvedAuth, resolveAuth } from './auth';
import { registerResourceTools } from './tools';
import type { AutoOptions, CrudMcpConfig, ResourceEndpoints, ResourceOptions } from './types';

function normalizePath(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

interface ResourceRegistration {
  path: string;
  endpoints: ResourceEndpoints;
  options: ResourceOptions;
}

/**
 * Exposes `hono-crud` resources as MCP tools over HTTP streaming transport.
 * Tool calls are re-dispatched into the mounted Hono app, so they share the
 * exact REST pipeline (auth, validation, hooks, serialization, pagination).
 *
 * The endpoint is stateless: every request gets its own `McpServer` and
 * transport, so a response can never reach another client and any isolate
 * (Cloudflare Workers) can serve any request.
 */
export class CrudMcpServer {
  private readonly auth: ResolvedAuth;
  private readonly registrations: ResourceRegistration[] = [];
  private readonly toolNames = new Set<string>();
  private readonly resourcePaths = new Set<string>();
  private autoRegistered = false;

  constructor(
    // biome-ignore lint/suspicious/noExplicitAny: re-dispatch targets any Hono app.
    private readonly app: Hono<any, any, any>,
    private readonly options: CrudMcpConfig,
  ) {
    this.auth = resolveAuth(options.auth);
    this.auth.mount(app);
  }

  /** Register MCP tools for a CRUD resource. `endpoints` is the same map passed to `registerCrud`. */
  resource(path: string, endpoints: ResourceEndpoints, options: ResourceOptions = {}): this {
    // Register once on a throwaway server to validate and name the tools now
    // (setup time); each request replays the registrations on a fresh server.
    const names = registerResourceTools(
      this.createMcpServer(),
      this.app,
      path,
      endpoints,
      this.options,
      options,
    );
    for (const name of names) {
      if (this.toolNames.has(name)) {
        throw new ConfigurationException(
          `@hono-crud/mcp: duplicate tool name "${name}". Disambiguate with ResourceOptions.name, a custom naming strategy, or per-tool name overrides.`,
        );
      }
      this.toolNames.add(name);
    }
    this.registrations.push({ path, endpoints, options });
    this.resourcePaths.add(normalizePath(path));
    return this;
  }

  private createMcpServer(): McpServer {
    return new McpServer(
      { name: this.options.name, version: this.options.version },
      this.options.instructions ? { instructions: this.options.instructions } : undefined,
    );
  }

  /** A server carrying every registered tool, built for a single request. */
  private buildServer(): McpServer {
    const server = this.createMcpServer();
    for (const { path, endpoints, options } of this.registrations) {
      registerResourceTools(server, this.app, path, endpoints, this.options, options);
    }
    return server;
  }

  /**
   * Auto-register every resource registered via `registerCrud(...)` (when
   * `options.auto` is set). Runs once, skipping paths already registered
   * manually so explicit `mcp.resource()` calls take precedence.
   */
  private runAutoDiscovery(): void {
    if (this.autoRegistered) return;
    this.autoRegistered = true;
    if (!this.options.auto) return;

    const config: AutoOptions = this.options.auto === true ? {} : this.options.auto;
    const includePaths = config.includePaths ?? [];
    const excludePaths = config.excludePaths ?? [];

    for (const { path, endpoints } of getRegisteredCrudResources(this.app)) {
      const normalized = normalizePath(path);
      if (this.resourcePaths.has(normalized)) continue; // manual registration wins
      if (!isPathIncluded(normalized, includePaths, excludePaths)) continue;

      const override = config.resources?.[path] ?? config.resources?.[normalized] ?? {};
      this.resource(normalized, endpoints, { operations: config.operations, ...override });
    }
  }

  /** Hono handler for the MCP endpoint. Mount with `app.all('/mcp', mcp.handler())`. */
  handler(): (c: Context) => Promise<Response | undefined> {
    // Runs once, after any manual `mcp.resource()` calls and all `registerCrud`.
    this.runAutoDiscovery();
    return async (c: Context) => {
      const denied = await this.auth.gate(c);
      if (denied) return denied;
      // Stateless: a transport without sessionIdGenerator serves exactly one
      // request, and a server binds one transport, so both are per request.
      const server = this.buildServer();
      const transport = new StreamableHTTPTransport();
      await server.connect(transport);
      return transport.handleRequest(c);
    };
  }
}

/** Create an MCP server bound to a Hono app. See {@link CrudMcpServer}. */
export function createCrudMcp(
  // biome-ignore lint/suspicious/noExplicitAny: re-dispatch targets any Hono app.
  app: Hono<any, any, any>,
  options: CrudMcpConfig,
): CrudMcpServer {
  return new CrudMcpServer(app, options);
}
