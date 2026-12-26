import {
  fail,
  succeed,
  type Approval,
  type Confirmation,
  type Decision,
  type ErrorCode,
  type Exception,
  type Resolution,
  type Result,
} from "./types";

export interface Transition {
  readonly exception: Exception;
  readonly approval: Approval;
}

export interface ProposeCommand {
  readonly exception: Exception;
  readonly approvalId: string;
  readonly actorId: string;
  readonly resolution: Resolution;
  readonly reason: string;
  readonly now: string;
}

/** open -> pending_approval */
export function proposeAction(command: ProposeCommand): Result<Transition> {
  const { exception, approvalId, actorId, resolution, reason, now } = command;
  if (exception.status !== "open") return fail("exception_not_open");

  return succeed({
    exception: { ...exception, status: "pending_approval", pendingApprovalId: approvalId },
    approval: {
      id: approvalId,
      tenantId: exception.tenantId,
      exceptionId: exception.id,
      resolution,
      status: "pending",
      proposedBy: actorId,
      proposalReason: reason,
      proposedAt: now,
      decidedBy: null,
      decisionReason: null,
      decidedAt: null,
    },
  });
}

/** Why nobody may decide this approval now, or null. Used before confirming and before deciding. */
function stateProblem(exception: Exception, approval: Approval): ErrorCode | null {
  if (approval.status !== "pending") return "approval_already_decided";
  if (exception.status !== "pending_approval" || exception.pendingApprovalId !== approval.id) {
    return "approval_exception_mismatch";
  }
  return null;
}

/** How long a person's confirmation can be used for. */
export const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export interface ConfirmCommand {
  readonly exception: Exception;
  readonly approval: Approval;
  readonly actorId: string;
  readonly decision: Decision;
  readonly tokenHash: string;
  readonly now: string;
}

/** Records that a person confirmed this decision. It changes nothing by itself. */
export function confirmDecision(command: ConfirmCommand): Result<Confirmation> {
  const { exception, approval, actorId, decision, tokenHash, now } = command;
  if (approval.proposedBy === actorId) return fail("self_approval_forbidden");
  const problem = stateProblem(exception, approval);
  if (problem) return fail(problem);

  return succeed({
    tokenHash,
    tenantId: approval.tenantId,
    approvalId: approval.id,
    approverId: actorId,
    decision,
    issuedAt: now,
    expiresAt: new Date(Date.parse(now) + CONFIRMATION_TTL_MS).toISOString(),
    usedAt: null,
  });
}

export interface DecideCommand {
  readonly exception: Exception;
  readonly approval: Approval;
  readonly actorId: string;
  readonly decision: Decision;
  readonly reason: string;
  /** What the caller's token matched: a stored confirmation, nothing, or no token was given. */
  readonly confirmation: Confirmation | "unknown" | "missing";
  readonly now: string;
}

export interface Decided extends Transition {
  /** Marked as used. Must be saved together with the decision. */
  readonly confirmation: Confirmation;
}

function confirmationProblem(command: DecideCommand): ErrorCode | null {
  const { confirmation, approval, actorId, decision, now } = command;
  if (confirmation === "missing") return "confirmation_required";
  if (confirmation === "unknown") return "confirmation_invalid";
  if (confirmation.approverId !== actorId) return "confirmation_wrong_approver";
  if (
    confirmation.tenantId !== approval.tenantId ||
    confirmation.approvalId !== approval.id ||
    confirmation.decision !== decision
  ) {
    return "confirmation_mismatch";
  }
  if (confirmation.usedAt !== null) return "confirmation_used";
  if (Date.parse(now) >= Date.parse(confirmation.expiresAt)) return "confirmation_expired";
  return null;
}

/** pending_approval -> resolved (approve) or open (reject) */
export function decideApproval(command: DecideCommand): Result<Decided> {
  const { exception, approval, actorId, decision, reason, now } = command;
  // Maker-checker comes first: a proposer gets the same answer whatever the state.
  if (approval.proposedBy === actorId) return fail("self_approval_forbidden");
  const problem = confirmationProblem(command) ?? stateProblem(exception, approval);
  if (problem) return fail(problem);

  const approved = decision === "approve";
  return succeed({
    exception: { ...exception, status: approved ? "resolved" : "open", pendingApprovalId: null },
    approval: {
      ...approval,
      status: approved ? "approved" : "rejected",
      decidedBy: actorId,
      decisionReason: reason,
      decidedAt: now,
    },
    // confirmationProblem has ruled out the two strings.
    confirmation: { ...(command.confirmation as Confirmation), usedAt: now },
  });
}
