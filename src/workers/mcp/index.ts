import { insufficientScope, OAuthResourceServer } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { TOOL_SCOPES } from "../../domain/policy";
import type { ToolName } from "../../domain/types";
import { D1Store } from "../../store/d1-store";
import { approvalUrls, type AuthProps, type AuthServerBinding } from "../shared/contract";
import { refuseIfTooMany } from "../shared/rate-limit";
import { handleApprovals } from "./approvals";
import { createMcpServer } from "./tools";

export interface McpEnv {
  DB: D1Database;
  /** Copies of each audit chain's head, kept outside the database. */
  AUDIT_ANCHORS: KVNamespace;
  AUTH_SERVER: AuthServerBinding & Fetcher;
  /** Counted separately for the MCP endpoint and the approval page. */
  MCP_LIMIT: RateLimit;
  /** The authorization server's public URL. */
  ISSUER: string;
  /** This endpoint's exact public URL, ending in /mcp. */
  MCP_SERVER_URL: string;
}

const { ISSUER, MCP_SERVER_URL } = env as unknown as McpEnv;
const APPROVAL_PAGE_URL = approvalUrls(MCP_SERVER_URL).resource;

async function isSingleToolCall(request: Request): Promise<boolean> {
  if (request.method !== "POST") return false;
  const body: unknown = await request.json().catch(() => null);
  return typeof body === "object" && body !== null && "method" in body && body.method === "tools/call";
}

const resourceServer = new OAuthResourceServer<McpEnv, AuthProps>({
  resourceMetadata: {
    resource: MCP_SERVER_URL,
    authorization_servers: [ISSUER],
    resource_name: "Gatekeeper MCP",
  },
  requiredScopes: ["mcp:read"],
  // The library checks the token's audience and expiry, and answers 401 without a valid one.
  validateToken: (workerEnv) => workerEnv.AUTH_SERVER.validateToken,
  handler: {
    async fetch(request, workerEnv, ctx) {
      const { userId, tenantId, role } = ctx.props;
      // The token's own scopes, which can be narrower than what the user first agreed to.
      const identity = { userId, tenantId, role, scopes: ctx.auth.scope };
      const store = new D1Store(workerEnv.DB, workerEnv.AUDIT_ANCHORS);
      let missingScopes: ToolName | null = null;

      const singleToolCall = await isSingleToolCall(request.clone());
      const response = await createMcpHandler(() =>
        createMcpServer({
          identity,
          store,
          approvalPageUrl: APPROVAL_PAGE_URL,
          onDenied: (tool, code) => {
            if (code === "insufficient_scope") missingScopes = tool;
          },
        }),
      )(request, workerEnv, ctx);
      if (!singleToolCall) return response;

      // Wait for the tool to finish. The domain has then decided, and audited any refusal, so a
      // missing scope can become the 403 that tells an MCP client which scopes to ask for.
      const body = await response.text();
      return missingScopes
        ? insufficientScope(ctx.auth, [...TOOL_SCOPES[missingScopes]])
        : new Response(body, response);
    },
  },
});

export default {
  async fetch(request, workerEnv, ctx) {
    const { pathname } = new URL(request.url);
    const forApprovals = pathname.startsWith("/approvals/");
    const route = forApprovals ? "/approvals" : "/mcp";
    // Before the token check, so that guessing tokens is limited too.
    const tooMany = await refuseIfTooMany(workerEnv.MCP_LIMIT, request, route);
    if (tooMany) return tooMany;
    if (forApprovals) return handleApprovals(request, workerEnv);
    return resourceServer.fetch(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<McpEnv>;
