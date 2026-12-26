import { createApprovalGate, type ApprovalGate } from "../src/domain/gate";
import { createTools, type ToolOptions, type Tools } from "../src/domain/service";
import { InMemoryStore, type Store } from "../src/domain/store";
import {
  CONFIRM_SCOPE,
  type Decision,
  type Exception,
  type Identity,
  type Resolution,
  type Role,
} from "../src/domain/types";

// Every tenant, person, shipment and event here is invented.
export const TENANT = "northwind-freight";
export const OTHER_TENANT = "harbor-parcels";
export const NOW = "2027-01-04T09:00:00.000Z";

const ALL_ROLE_SCOPES: Record<Role, readonly string[]> = {
  viewer: ["mcp:read"],
  operator: ["mcp:read", "mcp:write"],
  approver: ["mcp:read", "mcp:approve"],
};

export function identity(role: Role, overrides: Partial<Identity> = {}): Identity {
  return {
    userId: `user-${role}`,
    tenantId: TENANT,
    role,
    scopes: ALL_ROLE_SCOPES[role],
    ...overrides,
  };
}

export function exception(overrides: Partial<Exception> = {}): Exception {
  return {
    id: "exc-1",
    tenantId: TENANT,
    shipmentRef: "SHP-1001",
    description: "Two of six cartons arrived crushed.",
    status: "open",
    pendingApprovalId: null,
    createdAt: "2027-01-03T15:30:00.000Z",
    ...overrides,
  };
}

export function seededStore(): InMemoryStore {
  return new InMemoryStore([
    exception(),
    exception({ id: "exc-2", shipmentRef: "SHP-1002", description: "Address does not exist." }),
    exception({ id: "exc-9", tenantId: OTHER_TENANT, shipmentRef: "HRB-9001" }),
  ]);
}

export function toolsFor(caller: Identity, store: Store, options: ToolOptions = {}): Tools {
  return createTools(caller, store, { now: () => new Date(NOW), ...options });
}

/** The approval page, as the given user sees it after signing in there. */
export function gateFor(
  caller: Identity = identity("approver"),
  store: Store,
  options: ToolOptions = {},
): ApprovalGate {
  const signedIn = { ...caller, scopes: [CONFIRM_SCOPE] };
  return createApprovalGate(signedIn, store, { now: () => new Date(NOW), ...options });
}

/** Confirms on the approval page and returns the token the person is shown. */
export async function confirm(
  store: Store,
  approvalId: string,
  decision: Decision,
  userId = "user-approver",
): Promise<string> {
  const gate = gateFor(identity("approver", { userId }), store);
  const result = await gate.confirm({ approvalId, decision });
  if (!result.ok) throw new Error(`Setup failed: ${result.error.code}`);
  return result.data.token;
}

/** Proposes as the operator and returns the new approval's ID. */
export async function propose(
  store: Store,
  exceptionId = "exc-1",
  resolution: Resolution = "reship",
): Promise<string> {
  const result = await toolsFor(identity("operator"), store).propose_action({
    exceptionId,
    resolution,
    reason: "Replacement stock is available",
  });
  if (!result.ok) throw new Error(`Setup failed: ${result.error.code}`);
  return result.data.approval.id;
}

export async function auditEvents(store: Store, tenantId = TENANT) {
  return (await store.readAuditChain(tenantId)).events;
}
