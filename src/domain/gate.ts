import { confirmDecision } from "./approval";
import { sha256Hex } from "./audit";
import { authorizeConfirmation } from "./policy";
import {
  createRunner,
  deny,
  isOneOf,
  isText,
  readField,
  type Operation,
  type RunnerOptions,
} from "./runner";
import { MAX_ID_LENGTH } from "./service";
import type { Store } from "./store";
import {
  DECISIONS,
  type Approval,
  type Decision,
  type Exception,
  type Identity,
  type Result,
} from "./types";

export interface IssuedConfirmation {
  /** Shown to the approver once. Only its hash is stored. */
  readonly token: string;
  readonly approvalId: string;
  readonly decision: Decision;
  readonly expiresAt: string;
}

/**
 * What a signed-in person can do on the approval page. None of this is an MCP tool, so a model
 * that can only call tools has no way to reach it.
 */
export interface ApprovalGate {
  view(input: { approvalId: string }): Promise<Result<{ approval: Approval; exception: Exception }>>;
  confirm(input: { approvalId: string; decision: Decision }): Promise<Result<IssuedConfirmation>>;
}

const VIEW: Operation = {
  name: "view_approval",
  fields: ["approvalId"],
  authorize: authorizeConfirmation,
};
const CONFIRM: Operation = {
  name: "confirm_decision",
  fields: ["approvalId", "decision"],
  authorize: authorizeConfirmation,
};

/** 256 random bits. The prefix makes a leaked token easy to recognise. */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `gkc_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function createApprovalGate(
  identity: Identity,
  store: Store,
  options: RunnerOptions = {},
): ApprovalGate {
  const run = createRunner(identity, store, options);

  async function find(tenantId: string, input: unknown) {
    const approvalId = readField(input, "approvalId");
    if (!isText(approvalId, MAX_ID_LENGTH)) return deny("invalid_input");
    const approval = await store.getApproval(tenantId, approvalId);
    if (!approval) return deny("approval_not_found");
    const exception = await store.getException(tenantId, approval.exceptionId);
    if (!exception) return deny("exception_not_found");
    return { kind: "read", data: { approval, exception } } as const;
  }

  return {
    view: (input) => run(VIEW, input, ({ tenantId }) => find(tenantId, input)),

    confirm: (input) =>
      run(CONFIRM, input, async ({ tenantId, userId }, timestamp) => {
        const decision = readField(input, "decision");
        if (!isOneOf(DECISIONS, decision)) return deny("invalid_input");
        const found = await find(tenantId, input);
        if (found.kind === "deny") return found;

        const { approval } = found.data;
        const target = { target_type: "approval", target_id: approval.id } as const;
        const token = newToken();
        const outcome = confirmDecision({
          ...found.data,
          actorId: userId,
          decision,
          tokenHash: await sha256Hex(token),
          now: timestamp,
        });
        if (!outcome.ok) return deny(outcome.error.code, target);

        const { expiresAt } = outcome.data;
        return {
          kind: "write",
          data: { token, approvalId: approval.id, decision, expiresAt },
          changes: { confirmation: outcome.data },
          events: [
            {
              action: "confirmation_issued",
              ...target,
              payload: { exception_id: approval.exceptionId, decision, expires_at: expiresAt },
            },
          ],
        };
      }),
  };
}
