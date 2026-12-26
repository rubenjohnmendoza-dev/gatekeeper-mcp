import { decideApproval, proposeAction, type Transition } from "./approval";
import { redactText, sha256Hex, verifyChain } from "./audit";
import { cleanNote } from "./note";
import { authorize } from "./policy";
import {
  createRunner,
  deny,
  isOneOf,
  isText,
  readField,
  type EventBody,
  type Operation,
  type RunnerOptions,
  type Target,
} from "./runner";
import type { Store } from "./store";
import {
  DECISIONS,
  EXCEPTION_STATUSES,
  RESOLUTIONS,
  TOOL_NAMES,
  type Approval,
  type AuditEvent,
  type ChainVerification,
  type Decision,
  type Exception,
  type ExceptionStatus,
  type Identity,
  type Resolution,
  type Result,
  type ToolName,
} from "./types";

export const MAX_ID_LENGTH = 100;
export { MAX_REASON_LENGTH } from "./note";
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
  decide_approval: ["approvalId", "decision", "reason", "confirmationToken"],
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
    /** From the approval page. Optional in the type because a caller may leave it out and be refused. */
    confirmationToken?: string;
  }): Promise<Result<Transition>>;
}

export type ToolOptions = RunnerOptions;

const OPERATIONS = Object.fromEntries(
  TOOL_NAMES.map((name) => [
    name,
    { name, fields: TOOL_FIELDS[name], authorize: (caller) => authorize(caller, name) },
  ]),
) as Readonly<Record<ToolName, Operation>>;

function isIntegerBetween(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

/** The six tools, bound to one caller. */
export function createTools(identity: Identity, store: Store, options: ToolOptions = {}): Tools {
  const newId = options.newId ?? (() => crypto.randomUUID());
  const run = createRunner(identity, store, options);

  return {
    list_exceptions: (input) =>
      run(OPERATIONS.list_exceptions, input, async ({ tenantId }) => {
        const status = readField(input, "status");
        if (status !== undefined && !isOneOf(EXCEPTION_STATUSES, status)) return deny("invalid_input");
        return { kind: "read", data: await store.listExceptions(tenantId, status) };
      }),

    get_exception: (input) =>
      run(OPERATIONS.get_exception, input, async ({ tenantId }) => {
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
      run(OPERATIONS.get_audit_log, input, async ({ tenantId }) => {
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
      run(OPERATIONS.verify_audit_chain, input, async ({ tenantId }) => {
        const requested = readField(input, "tenantId");
        if (!isText(requested, MAX_ID_LENGTH)) return deny("invalid_input");
        if (requested !== tenantId) return deny("tenant_mismatch");
        const { events, head, anchor } = await store.readAuditChain(tenantId);
        return { kind: "read", data: await verifyChain(tenantId, events, head, anchor) };
      }),

    propose_action: (input) =>
      run(OPERATIONS.propose_action, input, async ({ tenantId, userId }, timestamp) => {
        const exceptionId = readField(input, "exceptionId");
        const resolution = readField(input, "resolution");
        const reason = cleanNote(readField(input, "reason"));
        if (
          !isText(exceptionId, MAX_ID_LENGTH) ||
          !isOneOf(RESOLUTIONS, resolution) ||
          reason === null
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
          changes: outcome.data,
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
      run(OPERATIONS.decide_approval, input, async ({ tenantId, userId }, timestamp) => {
        const approvalId = readField(input, "approvalId");
        const decision = readField(input, "decision");
        const reason = cleanNote(readField(input, "reason"));
        const token = readField(input, "confirmationToken");
        if (
          !isText(approvalId, MAX_ID_LENGTH) ||
          !isOneOf(DECISIONS, decision) ||
          reason === null ||
          (token !== undefined && !isText(token, MAX_ID_LENGTH))
        ) {
          return deny("invalid_input");
        }
        const approval = await store.getApproval(tenantId, approvalId);
        if (!approval) return deny("approval_not_found");
        const target: Target = { target_type: "approval", target_id: approval.id };
        const exception = await store.getException(tenantId, approval.exceptionId);
        if (!exception) return deny("exception_not_found", target);

        const confirmation =
          token === undefined
            ? "missing"
            : ((await store.getConfirmation(tenantId, await sha256Hex(token))) ?? "unknown");
        const outcome = decideApproval({
          exception,
          approval,
          actorId: userId,
          decision,
          reason,
          confirmation,
          now: timestamp,
        });
        if (!outcome.ok) return deny(outcome.error.code, target);
        // The confirmation is saved but not returned: callers don't need its hash.
        const { confirmation: used, ...transition } = outcome.data;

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
          data: transition,
          changes: { ...transition, confirmation: used },
          events: decision === "approve" ? [decided, resolved] : [decided],
        };
      }),
  };
}
