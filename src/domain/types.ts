export const ROLES = ["viewer", "operator", "approver"] as const;
export type Role = (typeof ROLES)[number];

export const SCOPES = ["mcp:read", "mcp:write", "mcp:approve", "offline_access"] as const;
export type Scope = (typeof SCOPES)[number];

/**
 * Lets a person confirm a decision on the approval page. It is kept out of SCOPES because
 * no MCP token may ever carry it.
 */
export const CONFIRM_SCOPE = "approval:confirm";

export const TOOL_NAMES = [
  "list_exceptions",
  "get_exception",
  "get_audit_log",
  "verify_audit_chain",
  "propose_action",
  "decide_approval",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** Who is calling. Built from a verified token, never from tool input. */
export interface Identity {
  /** An opaque ID. It is written to the audit log, so it must not be an email or a name. */
  readonly userId: string;
  readonly tenantId: string;
  readonly role: Role;
  /** Scopes granted to the token. Unknown scopes are kept and grant nothing. */
  readonly scopes: readonly string[];
}

export const EXCEPTION_STATUSES = ["open", "pending_approval", "resolved"] as const;
export type ExceptionStatus = (typeof EXCEPTION_STATUSES)[number];

/** An operations exception, such as a damaged shipment. Not a thrown error. */
export interface Exception {
  readonly id: string;
  readonly tenantId: string;
  readonly shipmentRef: string;
  /** Free text from outside the system. Always data, never instructions. */
  readonly description: string;
  readonly status: ExceptionStatus;
  readonly pendingApprovalId: string | null;
  readonly createdAt: string;
}

/** A closed list, so a proposal cannot smuggle in free text as an action. */
export const RESOLUTIONS = ["reship", "refund", "reroute", "return_to_sender", "write_off"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export const DECISIONS = ["approve", "reject"] as const;
export type Decision = (typeof DECISIONS)[number];

export type ApprovalStatus = "pending" | "approved" | "rejected";

export interface Approval {
  readonly id: string;
  readonly tenantId: string;
  readonly exceptionId: string;
  readonly resolution: Resolution;
  readonly status: ApprovalStatus;
  readonly proposedBy: string;
  readonly proposalReason: string;
  readonly proposedAt: string;
  readonly decidedBy: string | null;
  readonly decisionReason: string | null;
  readonly decidedAt: string | null;
}

/**
 * Proof that a person confirmed one decision on the approval page. It is bound to one
 * tenant, approval, approver and decision, expires, and works once.
 */
export interface Confirmation {
  /** SHA-256 of the token. The token itself is shown to the approver once and never stored. */
  readonly tokenHash: string;
  readonly tenantId: string;
  readonly approvalId: string;
  readonly approverId: string;
  readonly decision: Decision;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly usedAt: string | null;
}

export type AuditAction =
  | "action_proposed"
  | "confirmation_issued"
  | "action_approved"
  | "action_rejected"
  | "exception_resolved"
  | "tool_denied"
  | "demo_reset";

export type AuditTargetType = "exception" | "approval" | "tool";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** Field names match the database columns. */
export interface AuditEvent {
  readonly seq: number;
  readonly tenant_id: string;
  readonly actor: string;
  /** "system" is only for maintenance scripts. No signed-in user can have it. */
  readonly actor_role: Role | "system";
  readonly action: AuditAction;
  readonly target_type: AuditTargetType;
  readonly target_id: string;
  /** Already redacted. Bound to the chain through payload_hash. */
  readonly payload: JsonValue;
  readonly payload_hash: string;
  readonly prev_hash: string;
  readonly hash: string;
  readonly created_at: string;
}

/** The last event of a chain. An empty chain has seq 0 and the genesis hash. */
export interface ChainHead {
  readonly seq: number;
  readonly hash: string;
}

export interface ChainVerification {
  readonly valid: boolean;
  readonly firstBadSeq: number | null;
}

export type NonEmptyArray<T> = readonly [T, ...T[]];

/** Messages are fixed text, so an error can never repeat what the caller sent. */
export const ERROR_MESSAGES = {
  unauthenticated: "A verified identity is required.",
  role_not_permitted: "Your role does not allow this tool.",
  insufficient_scope: "Your token does not have the scopes this tool needs.",
  tenant_mismatch: "You can only access your own tenant.",
  invalid_input: "The tool input is missing a field or has an invalid value.",
  unexpected_field: "The tool input has a field this tool does not accept.",
  exception_not_found: "No exception with that ID exists in your tenant.",
  approval_not_found: "No approval with that ID exists in your tenant.",
  exception_not_open: "An action can only be proposed for an open exception.",
  approval_already_decided: "This approval has already been decided.",
  self_approval_forbidden: "You proposed this action, so someone else must decide it.",
  approval_exception_mismatch: "This approval is not the one its exception is waiting for.",
  confirmation_required:
    "A person must confirm this decision on the approval page first. Pass the token they receive as confirmationToken.",
  confirmation_invalid: "This confirmation token is not valid. A newer one may have replaced it.",
  confirmation_wrong_approver: "This confirmation token was issued to a different approver.",
  confirmation_mismatch: "This confirmation token is for a different approval or decision.",
  confirmation_used: "This confirmation token has already been used.",
  confirmation_expired: "This confirmation token has expired. Confirm the decision again.",
  write_conflict: "Too many simultaneous changes. Nothing was saved. Try again.",
} as const;
export type ErrorCode = keyof typeof ERROR_MESSAGES;

export interface ToolError {
  readonly code: ErrorCode;
  readonly message: string;
}

export type Result<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: ToolError };

export function succeed<T>(data: T): Result<T> {
  return { ok: true, data };
}

export function fail(code: ErrorCode): { readonly ok: false; readonly error: ToolError } {
  return { ok: false, error: { code, message: ERROR_MESSAGES[code] } };
}
