import { CONFIRM_SCOPE, ROLES, SCOPES, type Identity, type Role, type Scope, type ToolName } from "./types";

const READ_TOOLS = [
  "list_exceptions",
  "get_exception",
  "get_audit_log",
  "verify_audit_chain",
] as const satisfies readonly ToolName[];

export const ROLE_TOOLS: Readonly<Record<Role, readonly ToolName[]>> = {
  viewer: READ_TOOLS,
  operator: [...READ_TOOLS, "propose_action"],
  approver: [...READ_TOOLS, "decide_approval"],
};

/** State-changing tools also need mcp:read, because their results contain records. */
export const TOOL_SCOPES: Readonly<Record<ToolName, readonly Scope[]>> = {
  list_exceptions: ["mcp:read"],
  get_exception: ["mcp:read"],
  get_audit_log: ["mcp:read"],
  verify_audit_chain: ["mcp:read"],
  propose_action: ["mcp:read", "mcp:write"],
  decide_approval: ["mcp:read", "mcp:approve"],
};

/** The scopes a role needs to use every tool it is allowed. */
export function scopesForRole(role: Role): Scope[] {
  return SCOPES.filter((scope) => ROLE_TOOLS[role].some((tool) => TOOL_SCOPES[tool].includes(scope)));
}

/** Runtime check, because an identity crosses a trust boundary before it gets here. */
export function isIdentity(value: unknown): value is Identity {
  if (typeof value !== "object" || value === null) return false;
  const { userId, tenantId, role, scopes } = value as Record<string, unknown>;
  return (
    typeof userId === "string" &&
    userId.trim() !== "" &&
    typeof tenantId === "string" &&
    tenantId.trim() !== "" &&
    ROLES.some((known) => known === role) &&
    Array.isArray(scopes) &&
    scopes.every((scope) => typeof scope === "string")
  );
}

export type AuthorizationDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: "role_not_permitted" | "insufficient_scope" };

/** Both layers must agree: the role from the identity, and the scopes on the token. */
export function authorize(identity: Identity, tool: ToolName): AuthorizationDecision {
  if (!ROLE_TOOLS[identity.role].includes(tool)) {
    return { allowed: false, code: "role_not_permitted" };
  }
  if (!TOOL_SCOPES[tool].every((scope) => identity.scopes.includes(scope))) {
    return { allowed: false, code: "insufficient_scope" };
  }
  return { allowed: true };
}

/** Confirming on the approval page needs the approver role and a scope no MCP token can have. */
export function authorizeConfirmation(identity: Identity): AuthorizationDecision {
  if (identity.role !== "approver") return { allowed: false, code: "role_not_permitted" };
  if (!identity.scopes.includes(CONFIRM_SCOPE)) return { allowed: false, code: "insufficient_scope" };
  return { allowed: true };
}
