import { decideApproval, proposeAction, type Transition } from "./approval";
import { redactText, sealEvents, verifyChain, type AuditDraft } from "./audit";
import { authorize, isIdentity } from "./policy";
import type { Store } from "./store";
import {
  DECISIONS,
  EXCEPTION_STATUSES,
  RESOLUTIONS,
  fail,
  succeed,
  type Approval,
  type AuditEvent,
  type ChainVerification,
  type Decision,
  type ErrorCode,
  type Exception,
  type ExceptionStatus,
  type Identity,
  type NonEmptyArray,
  type Resolution,
  type Result,
  type ToolName,
} from "./types";

export const MAX_ID_LENGTH = 100;
export const MAX_REASON_LENGTH = 500;
export const DEFAULT_LOG_LIMIT = 50;
export const MAX_LOG_LIMIT = 200;

/**
 * Every field each tool accepts. Anything else is refused, not ignored, so a call that
 * carries extra context, such as a chat history, fails and leaves a record.
 */
export const TOOL_FIELDS: Readonly<Record<ToolName, readonly string[]>> = {
  list_exceptions: ["status"],
  get_exception: ["exceptionId"],
  get_audit_log: ["afterSeq", "limit"],
  verify_audit_chain: ["tenantId"],
  propose_action: ["exceptionId", "resolution", "reason"],
  decide_approval: ["approvalId", "decision", "reason"],
};

export interface Tools {
  list_exceptions(input?: { status?: ExceptionStatus }): Promise<Result<Exception[]>>;
  /** Includes the pending approval, which is how an approver finds the approval ID. */
  get_exception(input: {
    exceptionId: string;
  }): Promise<Result<{ exception: Exception; pendingApproval: Approval | null }>>;
  get_audit_log(input?: { afterSeq?: number; limit?: number }): Promise<Result<AuditEvent[]>>;
  verify_audit_chain(input: { tenantId: string }): Promise<Result<ChainVerification>>;
  propose_action(input: {
    exceptionId: string;
    resolution: Resolution;
    reason: string;
  }): Promise<Result<Transition>>;
  decide_approval(input: {
    approvalId: string;
    decision: Decision;
    reason: string;
  }): Promise<Result<Transition>>;
}

export interface ToolOptions {
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** How many times to redo a write after another one got to the chain first. */
  readonly maxCommitAttempts?: number;
}

type EventBody = Pick<AuditDraft, "action" | "target_type" | "target_id" | "payload">;
type Target = Pick<AuditDraft, "target_type" | "target_id">;

interface Denial {
  readonly kind: "deny";
  readonly code: ErrorCode;
  /** Only ever a stored record's own ID, never the ID the caller sent. */
  readonly target?: Target;
}

/** What a tool wants to happen. Nothing is saved until the plan is committed. */
type Plan<T> =
  | { readonly kind: "read"; readonly data: T }
  | {
      readonly kind: "write";
      readonly data: T;
      readonly transition: Transition;
      readonly events: NonEmptyArray<EventBody>;
    }
  | Denial;

function deny(code: ErrorCode, target?: Target): Denial {
  return target ? { kind: "deny", code, target } : { kind: "deny", code };
}

// Tool input comes from a model, so it is checked at runtime whatever its type says.
function readField(input: unknown, key: string): unknown {
  return typeof input === "object" && input !== null
    ? (input as Record<string, unknown>)[key]
    : undefined;
}

/** Finds problems with the input as a whole. Each tool then checks its own values. */
function checkShape(tool: ToolName, input: unknown): ErrorCode | null {
  if (input === undefined) return null;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "invalid_input";
  const known = TOOL_FIELDS[tool];
  const hasUnknown = Reflect.ownKeys(input).some((key) => !known.some((field) => field === key));
  return hasUnknown ? "unexpected_field" : null;
}

function isText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= maxLength;
}

function isOneOf<T extends string>(options: readonly T[], value: unknown): value is T {
  return options.some((option) => option === value);
}

function isIntegerBetween(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

/** The six tools, bound to one caller. */
export function createTools(identity: Identity, store: Store, options: ToolOptions = {}): Tools {
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID());
  const maxCommitAttempts = options.maxCommitAttempts ?? 10;
  // Copied, so a later change to the caller's object cannot raise its access.
  const caller: unknown = structuredClone(identity);

  async function run<T>(
    tool: ToolName,
    input: unknown,
    makePlan: (caller: Identity, timestamp: string) => Promise<Plan<T>>,
  ): Promise<Result<T>> {
    // Without a verified identity there is no tenant whose chain could record this.
    if (!isIdentity(caller)) return fail("unauthenticated");

    for (let attempt = 0; attempt < maxCommitAttempts; attempt += 1) {
      // Read the head before any record. See Store.commit.
      const head = await store.getAuditHead(caller.tenantId);
      const timestamp = now().toISOString();
      const access = authorize(caller, tool);
      const refusal = access.allowed ? checkShape(tool, input) : access.code;
      const plan = refusal ? deny(refusal) : await makePlan(caller, timestamp);
      if (plan.kind === "read") return succeed(plan.data);

      const bodies: NonEmptyArray<EventBody> =
        plan.kind === "write"
          ? plan.events
          : [
              {
                action: "tool_denied",
                ...(plan.target ?? { target_type: "tool", target_id: tool }),
                payload: { tool, reason: plan.code },
              },
            ];
      const stamp = (body: EventBody): AuditDraft => ({
        ...body,
        tenant_id: caller.tenantId,
        actor: caller.userId,
        actor_role: caller.role,
        created_at: timestamp,
      });
      const [firstBody, ...otherBodies] = bodies;
      const events = await sealEvents(head, [stamp(firstBody), ...otherBodies.map(stamp)]);

      const committed = await store.commit({
        tenantId: caller.tenantId,
        events,
        ...(plan.kind === "write" ? plan.transition : {}),
      });
      if (committed.ok) return plan.kind === "write" ? succeed(plan.data) : fail(plan.code);
    }
    return fail("write_conflict");
  }

  return {
    list_exceptions: (input) =>
      run("list_exceptions", input, async ({ tenantId }) => {
        const status = readField(input, "status");
        if (status !== undefined && !isOneOf(EXCEPTION_STATUSES, status)) return deny("invalid_input");
        return { kind: "read", data: await store.listExceptions(tenantId, status) };
      }),

    get_exception: (input) =>
      run("get_exception", input, async ({ tenantId }) => {
        const exceptionId = readField(input, "exceptionId");
        if (!isText(exceptionId, MAX_ID_LENGTH)) return deny("invalid_input");
        const exception = await store.getException(tenantId, exceptionId);
        if (!exception) return deny("exception_not_found");
        const pendingApproval = exception.pendingApprovalId
          ? await store.getApproval(tenantId, exception.pendingApprovalId)
          : null;
        return { kind: "read", data: { exception, pendingApproval } };
      }),

    get_audit_log: (input) =>
      run("get_audit_log", input, async ({ tenantId }) => {
        const afterSeq = readField(input, "afterSeq") ?? 0;
        const limit = readField(input, "limit") ?? DEFAULT_LOG_LIMIT;
        if (
          !isIntegerBetween(afterSeq, 0, Number.MAX_SAFE_INTEGER) ||
          !isIntegerBetween(limit, 1, MAX_LOG_LIMIT)
        ) {
          return deny("invalid_input");
        }
        return { kind: "read", data: await store.listAuditEvents(tenantId, afterSeq, limit) };
      }),

    verify_audit_chain: (input) =>
      run("verify_audit_chain", input, async ({ tenantId }) => {
        const requested = readField(input, "tenantId");
        if (!isText(requested, MAX_ID_LENGTH)) return deny("invalid_input");
        if (requested !== tenantId) return deny("tenant_mismatch");
        const { events, head } = await store.readAuditChain(tenantId);
        return { kind: "read", data: await verifyChain(tenantId, events, head) };
      }),

    propose_action: (input) =>
      run("propose_action", input, async ({ tenantId, userId }, timestamp) => {
        const exceptionId = readField(input, "exceptionId");
        const resolution = readField(input, "resolution");
        const reason = readField(input, "reason");
        if (
          !isText(exceptionId, MAX_ID_LENGTH) ||
          !isOneOf(RESOLUTIONS, resolution) ||
          !isText(reason, MAX_REASON_LENGTH)
        ) {
          return deny("invalid_input");
        }
        const exception = await store.getException(tenantId, exceptionId);
        if (!exception) return deny("exception_not_found");

        const outcome = proposeAction({
          exception,
          approvalId: newId(),
          actorId: userId,
          resolution,
          reason,
          now: timestamp,
        });
        if (!outcome.ok) {
          return deny(outcome.error.code, { target_type: "exception", target_id: exception.id });
        }
        const { approval } = outcome.data;
        return {
          kind: "write",
          data: outcome.data,
          transition: outcome.data,
          events: [
            {
              action: "action_proposed",
              target_type: "approval",
              target_id: approval.id,
              payload: { exception_id: exception.id, resolution, reason: redactText(reason) },
            },
          ],
        };
      }),

    decide_approval: (input) =>
      run("decide_approval", input, async ({ tenantId, userId }, timestamp) => {
        const approvalId = readField(input, "approvalId");
        const decision = readField(input, "decision");
        const reason = readField(input, "reason");
        if (
          !isText(approvalId, MAX_ID_LENGTH) ||
          !isOneOf(DECISIONS, decision) ||
          !isText(reason, MAX_REASON_LENGTH)
        ) {
          return deny("invalid_input");
        }
        const approval = await store.getApproval(tenantId, approvalId);
        if (!approval) return deny("approval_not_found");
        const target: Target = { target_type: "approval", target_id: approval.id };
        const exception = await store.getException(tenantId, approval.exceptionId);
        if (!exception) return deny("exception_not_found", target);

        const outcome = decideApproval({
          exception,
          approval,
          actorId: userId,
          decision,
          reason,
          now: timestamp,
        });
        if (!outcome.ok) return deny(outcome.error.code, target);

        const decided: EventBody = {
          action: decision === "approve" ? "action_approved" : "action_rejected",
          ...target,
          payload: { exception_id: exception.id, decision, reason: redactText(reason) },
        };
        const resolved: EventBody = {
          action: "exception_resolved",
          target_type: "exception",
          target_id: exception.id,
          payload: { approval_id: approval.id, resolution: approval.resolution },
        };
        return {
          kind: "write",
          data: outcome.data,
          transition: outcome.data,
          events: decision === "approve" ? [decided, resolved] : [decided],
        };
      }),
  };
}
