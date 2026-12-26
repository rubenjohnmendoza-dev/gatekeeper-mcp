import { describe, expect, it } from "vitest";
import {
  confirmDecision,
  decideApproval,
  proposeAction,
  type DecideCommand,
  type Transition,
} from "../src/domain/approval";
import type { Approval, Confirmation, ErrorCode, Exception, Result } from "../src/domain/types";
import { exception, NOW, TENANT } from "./fixtures";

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

function confirmation(overrides: Partial<Confirmation> = {}): Confirmation {
  return {
    tokenHash: "h".repeat(64),
    tenantId: TENANT,
    approvalId: "apr-1",
    approverId: "checker",
    decision: "approve",
    issuedAt: NOW,
    expiresAt: "2027-01-04T09:05:00.000Z",
    usedAt: null,
    ...overrides,
  };
}

function decide(
  input: { exception: Exception; approval: Approval } & Partial<DecideCommand>,
) {
  return decideApproval({
    actorId: "checker",
    decision: "approve",
    reason: "Photos match",
    confirmation: confirmation(),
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

describe("confirmations", () => {
  const cases: [string, DecideCommand["confirmation"], ErrorCode][] = [
    ["missing", "missing", "confirmation_required"],
    ["unknown", "unknown", "confirmation_invalid"],
    ["another approver's", confirmation({ approverId: "someone" }), "confirmation_wrong_approver"],
    ["another approval's", confirmation({ approvalId: "apr-2" }), "confirmation_mismatch"],
    ["another tenant's", confirmation({ tenantId: "other" }), "confirmation_mismatch"],
    ["the opposite decision's", confirmation({ decision: "reject" }), "confirmation_mismatch"],
    ["used", confirmation({ usedAt: NOW }), "confirmation_used"],
    ["expired", confirmation({ expiresAt: NOW }), "confirmation_expired"],
  ];

  it.each(cases)("refuses a decision with %s confirmation", (_name, given, code) => {
    expect(codeOf(decide({ ...proposed(), confirmation: given }))).toBe(code);
  });

  it("marks the confirmation as used in the same result as the decision", () => {
    const result = decide(proposed());
    expect(result.ok && result.data.confirmation).toEqual(confirmation({ usedAt: NOW }));
  });

  it("cannot be created by the proposer or for a decided approval", () => {
    const pending = proposed();
    const base = { decision: "approve", tokenHash: "h".repeat(64), now: NOW } as const;
    expect(codeOf(confirmDecision({ ...pending, ...base, actorId: "maker" }))).toBe(
      "self_approval_forbidden",
    );
    const decided = decide(pending);
    if (!decided.ok) throw new Error(decided.error.code);
    expect(codeOf(confirmDecision({ ...decided.data, ...base, actorId: "checker" }))).toBe(
      "approval_already_decided",
    );
  });
});
