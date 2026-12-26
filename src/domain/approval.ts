import {
  fail,
  succeed,
  type Approval,
  type Decision,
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

export interface DecideCommand {
  readonly exception: Exception;
  readonly approval: Approval;
  readonly actorId: string;
  readonly decision: Decision;
  readonly reason: string;
  readonly now: string;
}

/** pending_approval -> resolved (approve) or open (reject) */
export function decideApproval(command: DecideCommand): Result<Transition> {
  const { exception, approval, actorId, decision, reason, now } = command;
  // Maker-checker comes first: a proposer gets the same answer whatever the state.
  if (approval.proposedBy === actorId) return fail("self_approval_forbidden");
  if (approval.status !== "pending") return fail("approval_already_decided");
  if (exception.status !== "pending_approval" || exception.pendingApprovalId !== approval.id) {
    return fail("approval_exception_mismatch");
  }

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
  });
}
