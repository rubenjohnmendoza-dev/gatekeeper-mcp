import { sealEvents, type AuditDraft } from "./audit";
import { isIdentity, type AuthorizationDecision } from "./policy";
import type { Store, StoreChange } from "./store";
import {
  fail,
  succeed,
  type ErrorCode,
  type Identity,
  type NonEmptyArray,
  type Result,
} from "./types";

export interface RunnerOptions {
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** How many times to redo a write after another one got to the chain first. */
  readonly maxCommitAttempts?: number;
}

export type EventBody = Pick<AuditDraft, "action" | "target_type" | "target_id" | "payload">;
export type Target = Pick<AuditDraft, "target_type" | "target_id">;

interface Denial {
  readonly kind: "deny";
  readonly code: ErrorCode;
  /** Only ever a stored record's own ID, never the ID the caller sent. */
  readonly target?: Target;
}

/** What an operation wants to happen. Nothing is saved until the plan is committed. */
export type Plan<T> =
  | { readonly kind: "read"; readonly data: T }
  | {
      readonly kind: "write";
      readonly data: T;
      readonly changes: Pick<StoreChange, "exception" | "approval" | "confirmation">;
      readonly events: NonEmptyArray<EventBody>;
    }
  | Denial;

/** Something a caller can ask for: an MCP tool, or an action on the approval page. */
export interface Operation {
  readonly name: string;
  /** Every field it accepts. Anything else is refused, not ignored. */
  readonly fields: readonly string[];
  authorize(caller: Identity): AuthorizationDecision;
}

export function deny(code: ErrorCode, target?: Target): Denial {
  return target ? { kind: "deny", code, target } : { kind: "deny", code };
}

// Input comes from a model or a web form, so it is checked at runtime whatever its type says.
export function readField(input: unknown, key: string): unknown {
  return typeof input === "object" && input !== null
    ? (input as Record<string, unknown>)[key]
    : undefined;
}

export function isText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= maxLength;
}

export function isOneOf<T extends string>(options: readonly T[], value: unknown): value is T {
  return options.some((option) => option === value);
}

/** Finds problems with the input as a whole. Each operation then checks its own values. */
function checkShape(fields: readonly string[], input: unknown): ErrorCode | null {
  if (input === undefined) return null;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "invalid_input";
  const hasUnknown = Reflect.ownKeys(input).some((key) => !fields.some((field) => field === key));
  return hasUnknown ? "unexpected_field" : null;
}

/** Waits a short random time, so that callers who collided don't collide again in step. */
function backOff(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(10 * attempt, 100)));
}

export type Run = <T>(
  operation: Operation,
  input: unknown,
  makePlan: (caller: Identity, timestamp: string) => Promise<Plan<T>>,
) => Promise<Result<T>>;

/**
 * The one path every operation takes: check the identity, access and input, work out a plan,
 * then save it with its audit events, or save nothing.
 */
export function createRunner(identity: Identity, store: Store, options: RunnerOptions): Run {
  const now = options.now ?? (() => new Date());
  const maxCommitAttempts = options.maxCommitAttempts ?? 10;
  // Copied, so a later change to the caller's object cannot raise its access.
  const caller: unknown = structuredClone(identity);

  return async (operation, input, makePlan) => {
    // Without a verified identity there is no tenant whose chain could record this.
    if (!isIdentity(caller)) return fail("unauthenticated");

    for (let attempt = 0; attempt < maxCommitAttempts; attempt += 1) {
      if (attempt > 0) await backOff(attempt);
      // Read the head before any record. See Store.commit.
      const head = await store.getAuditHead(caller.tenantId);
      const timestamp = now().toISOString();
      const access = operation.authorize(caller);
      const refusal = access.allowed ? checkShape(operation.fields, input) : access.code;
      const plan = refusal ? deny(refusal) : await makePlan(caller, timestamp);
      if (plan.kind === "read") return succeed(plan.data);

      const bodies: NonEmptyArray<EventBody> =
        plan.kind === "write"
          ? plan.events
          : [
              {
                action: "tool_denied",
                ...(plan.target ?? { target_type: "tool", target_id: operation.name }),
                payload: { tool: operation.name, reason: plan.code },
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
        ...(plan.kind === "write" ? plan.changes : {}),
      });
      if (committed.ok) return plan.kind === "write" ? succeed(plan.data) : fail(plan.code);
    }
    return fail("write_conflict");
  };
}
