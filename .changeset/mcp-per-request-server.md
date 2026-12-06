---
'@hono-crud/mcp': patch
---

The `/mcp` handler builds a new MCP server and transport for each request. It used to share one session-less `StreamableHTTPTransport` across all requests, which cannot tell which client a response belongs to, so concurrent clients could receive each other's responses. `@hono/mcp` 0.4 now rejects that setup (a second request throws). Tool names are still validated once at setup, and the endpoint stays stateless, so any isolate or replica (Cloudflare Workers included) can serve any request.

`@hono/mcp` moves to `^0.4.0`. It requires `@modelcontextprotocol/sdk` `^1.32.2`, so this package's peer range for the SDK moves from `^1.25.1` to `^1.32.2`: upgrade the SDK if you are on an older 1.x.
