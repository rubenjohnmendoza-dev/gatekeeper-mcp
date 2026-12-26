import { describe, expect, it } from "vitest";
import { decideApproval, proposeAction, type Transition } from "../src/domain/approval";
import type { Approval, ErrorCode, Exception, Result } from "../src/domain/types";
import { exception, NOW } from "./fixtures";

function codeOf(result: Result<unknown>): ErrorCode | null {
  return result.ok ? null : result.error.code;
}

function proposed(): Transition {
  const result = proposeAction({
    exception: exception(),
    approvalId: "apr-1",
    actorId: "maker",
    resolution: "refund",
    reason: "Goods destroyed",
    now: NOW,
  });
  if (!result.ok) throw new Error(result.error.code);
  return result.data;
}

function decide(input: { exception: Exception; approval: Approval; actorId?: string }) {
  return decideApproval({
    actorId: "checker",
    decision: "approve",
    reason: "Photos match",
    now: NOW,
    ...input,
  });
}

describe("proposeAction", () => {
  it("moves an open exception to pending_approval and links the approval", () => {
    const { exception: updated, approval } = proposed();
    expect(updated).toEqual(exception({ status: "pending_approval", pendingApprovalId: "apr-1" }));
    expect(approval).toEqual({
      id: "apr-1",
      tenantId: updated.tenantId,
      exceptionId: "exc-1",
      resolution: "refund",
      status: "pending",
      proposedBy: "maker",
      proposalReason: "Goods destroyed",
      proposedAt: NOW,
      decidedBy: null,
      decisionReason: null,
      decidedAt: null,
    });
  });

  it.each(["pending_approval", "resolved"] as const)("refuses a %s exception", (status) => {
    const result = proposeAction({
      exception: exception({ status }),
      approvalId: "apr-2",
      actorId: "maker",
      resolution: "refund",
      reason: "Again",
      now: NOW,
    });
    expect(codeOf(result)).toBe("exception_not_open");
  });
});

describe("decideApproval", () => {
  it("does not change the records it was given", () => {
    const before = proposed();
    const copy = structuredClone(before);
    expect(decide(before).ok).toBe(true);
    expect(before).toEqual(copy);
  });

  it.each(["approved", "rejected"] as const)("refuses an approval that is already %s", (status) => {
    const { exception: current, approval } = proposed();
    const result = decide({ exception: current, approval: { ...approval, status } });
    expect(codeOf(result)).toBe("approval_already_decided");
  });

  it("refuses the proposer whether or not the approval is still pending", () => {
    const { exception: current, approval } = proposed();
    for (const status of ["pending", "approved"] as const) {
      const result = decide({
        exception: current,
        approval: { ...approval, status },
        actorId: "maker",
      });
      expect(codeOf(result)).toBe("self_approval_forbidden");
    }
  });

  it("refuses an approval its exception is not waiting for", () => {
    const { exception: current, approval } = proposed();
    const mismatches: Exception[] = [
      { ...current, pendingApprovalId: "apr-other" },
      { ...current, status: "open" },
    ];
    for (const mismatch of mismatches) {
      expect(codeOf(decide({ exception: mismatch, approval }))).toBe("approval_exception_mismatch");
    }
  });
});
