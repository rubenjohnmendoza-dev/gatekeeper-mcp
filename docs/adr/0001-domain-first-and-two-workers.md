# ADR 0001: test the domain first, then use two Workers

- Status: accepted
- Date: 26 December 2026
- Reviewed for Phase 2 on 26 December 2026: decision kept. See the end.

## Context

Gatekeeper will be a remote MCP server on Cloudflare Workers, with OAuth and a D1 database. Its value is in a few rules: who may call a tool, who may approve, and what gets recorded. Those rules don't depend on Cloudflare.

## Decision 1: the domain core has no Workers dependency

The core in `src/domain` uses only standard JavaScript and Web Crypto, which Node and Workers both provide. It is tested in plain Node, with an in-memory store.

**Why**

- The security rules can be tested thoroughly in seconds, with no emulator or account.
- A failing test points at a rule, not at network or database setup.
- The `Store` interface had to state its concurrency contract before a database existed. Any adapter must refuse a second event on the same `prev_hash`.

**What it costs**

- Passing tests say nothing about D1, OAuth or the Workers runtime. Phase 2 needs its own integration tests.
- The in-memory store commits in one synchronous step. D1 must get the same result from `UNIQUE(tenant_id, prev_hash)` inside a `batch()`, and that has to be proven against D1 itself.

## Decision 2: Phase 2 uses two Workers

| Worker | Holds | Never holds |
|---|---|---|
| Authorization server | Sign-in, consent, token issuing, signing secrets | Exceptions, approvals, audit log |
| Resource server (the MCP server) | The six tools and the database | Passwords, sign-in sessions, token-signing secrets |

**Why**

- **Smaller blast radius.** The resource server handles untrusted text and model-driven calls. A bug there shouldn't expose the means to create tokens.
- **A clear boundary.** The MCP authorization specification treats the MCP server as an OAuth resource server, separate from the authorization server's role. Two Workers make that split real.
- **Replaceable sign-in.** A company could swap in its own identity provider without changing the tools.

**What it costs**

- Two deployments, two sets of settings, and a token check between them.
- The resource server must check issuer, audience, expiry and scopes itself. Forgetting the audience check is a known risk, so it needs its own test.

## Phase 2 review

The question was whether one Worker with `OAuthProvider` had become the standard, simpler and equally safe choice. It hasn't. Cloudflare's [authorization guide](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/) now builds two Workers, and treats the single `OAuthProvider` Worker as an existing setup to migrate from.

So the decision stands, and is now built:

- **`gatekeeper-auth`** uses `OAuthAuthorizationServer`. It holds the sessions, grants and tokens in its own KV namespace, and has no access to the database.
- **`gatekeeper-mcp`** uses `OAuthResourceServer`. It holds the database, and has no access to the KV namespace with grants and tokens.
- A **Service Binding** joins them. The MCP Worker calls `validateToken()` privately, so there is no public token-checking endpoint. The library checks audience and expiry, and our tests check that it does.

One thing was added to the original plan. The approval page is a second OAuth resource, so its tokens and the MCP tokens can't be used in place of each other. [ADR 0002](0002-human-confirmation-gate.md) explains it.

**Names that changed.** Checked against the current documentation rather than memory:

| Expected | Current |
|---|---|
| `@cloudflare/vitest-pool-workers` | `@cloudflare/vitest-plugin` |
| `OAuthProvider` in one Worker | `OAuthAuthorizationServer` and `OAuthResourceServer` |
| `McpAgent`, or `createMcpHandler` from `agents/mcp` with SDK v1 | `createMcpHandler` from `agents/mcp/server` with `@modelcontextprotocol/server` (SDK v2) |

**A choice inside the MCP Worker.** It uses the SDK's low-level `Server`, not `McpServer`. `McpServer` checks tool input before our code runs, so a refused call would never reach the audit log.

## Alternatives considered

- **One Worker for both jobs.** Simpler to deploy, and reasonable for a small tool. Rejected because the secrets that create tokens would sit beside the code that handles untrusted input.
- **Start with Workers and D1, then test through them.** Rejected because early failures would mix rule mistakes with setup mistakes.
- **Only a hosted identity provider.** Still possible later. It would replace the first Worker and leave the second unchanged.
