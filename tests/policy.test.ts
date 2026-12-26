import { describe, expect, it } from "vitest";
import { authorize, isIdentity, scopesForRole } from "../src/domain/policy";
import { ROLES, SCOPES, TOOL_NAMES, type Role, type ToolName } from "../src/domain/types";
import { identity } from "./fixtures";

// Written out by hand from the spec, so a mistake in policy.ts cannot hide here.
const EXPECTED: Record<ToolName, Record<Role, boolean>> = {
  list_exceptions: { viewer: true, operator: true, approver: true },
  get_exception: { viewer: true, operator: true, approver: true },
  get_audit_log: { viewer: true, operator: true, approver: true },
  verify_audit_chain: { viewer: true, operator: true, approver: true },
  propose_action: { viewer: false, operator: true, approver: false },
  decide_approval: { viewer: false, operator: false, approver: true },
};

const REQUIRED_SCOPES: Record<ToolName, string[]> = {
  list_exceptions: ["mcp:read"],
  get_exception: ["mcp:read"],
  get_audit_log: ["mcp:read"],
  verify_audit_chain: ["mcp:read"],
  propose_action: ["mcp:read", "mcp:write"],
  decide_approval: ["mcp:read", "mcp:approve"],
};

const matrix = TOOL_NAMES.flatMap((tool) =>
  ROLES.map((role) => ({ tool, role, allowed: EXPECTED[tool][role] })),
);

describe("role layer", () => {
  it.each(matrix)("$role calling $tool with every scope: allowed = $allowed", (row) => {
    expect(authorize(identity(row.role, { scopes: SCOPES }), row.tool)).toEqual(
      row.allowed ? { allowed: true } : { allowed: false, code: "role_not_permitted" },
    );
  });
});

describe("scope layer", () => {
  const permitted = matrix.filter((row) => row.allowed);

  it.each(permitted)("$role calling $tool needs exactly the documented scopes", ({ tool, role }) => {
    const required = REQUIRED_SCOPES[tool];
    expect(authorize(identity(role, { scopes: required }), tool)).toEqual({ allowed: true });
    for (const missing of required) {
      const scopes = SCOPES.filter((scope) => scope !== missing);
      expect(authorize(identity(role, { scopes }), tool)).toEqual({
        allowed: false,
        code: "insufficient_scope",
      });
    }
  });

  it("does not let a scope stand in for a role", () => {
    const viewer = identity("viewer", { scopes: SCOPES });
    expect(authorize(viewer, "decide_approval")).toEqual({
      allowed: false,
      code: "role_not_permitted",
    });
  });

  it("grants nothing for offline_access or for scopes it does not know", () => {
    const caller = identity("viewer", { scopes: ["offline_access", "mcp:*", "MCP:READ"] });
    expect(authorize(caller, "list_exceptions")).toEqual({
      allowed: false,
      code: "insufficient_scope",
    });
  });

  it("maps each role to the scopes in the spec", () => {
    expect(scopesForRole("viewer")).toEqual(["mcp:read"]);
    expect(scopesForRole("operator")).toEqual(["mcp:read", "mcp:write"]);
    expect(scopesForRole("approver")).toEqual(["mcp:read", "mcp:approve"]);
  });
});

describe("isIdentity", () => {
  it("accepts a complete identity", () => {
    expect(isIdentity(identity("viewer"))).toBe(true);
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a string", "user-viewer"],
    ["a blank user", { ...identity("viewer"), userId: " " }],
    ["a missing tenant", { ...identity("viewer"), tenantId: undefined }],
    ["a blank tenant", { ...identity("viewer"), tenantId: "" }],
    ["an unknown role", { ...identity("viewer"), role: "admin" }],
    ["a role named after an object property", { ...identity("viewer"), role: "constructor" }],
    ["scopes as one string", { ...identity("viewer"), scopes: "mcp:read" }],
    ["a scope that is not text", { ...identity("viewer"), scopes: [1] }],
  ])("rejects %s", (_name, value) => {
    expect(isIdentity(value)).toBe(false);
  });
});
