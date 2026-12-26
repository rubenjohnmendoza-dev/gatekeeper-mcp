import type { AuthorizationServerBinding } from "@cloudflare/workers-oauth-provider";
import type { Identity } from "../../domain/types";

/** What the authorization server stores with a grant. Scopes come from the token itself. */
export type AuthProps = Omit<Identity, "scopes">;

/** The private methods the MCP server calls over its Service Binding. */
export interface AuthServerBinding extends AuthorizationServerBinding<AuthProps> {
  /** The approval page's own OAuth client ID. */
  approvalPageClientId(): Promise<string>;
}

/**
 * The approval page is a separate OAuth resource from the MCP endpoint. Tokens are bound to one
 * resource, so an MCP client's token is useless on the page, and the page's token is useless
 * at /mcp.
 */
export function approvalUrls(mcpServerUrl: string): { resource: string; callback: string } {
  const { origin } = new URL(mcpServerUrl);
  return { resource: `${origin}/approvals`, callback: `${origin}/approvals/callback` };
}
