import type { AuditEvent, ChainHead, ChainVerification, JsonValue, NonEmptyArray } from "./types";

export const GENESIS_HASH = "0".repeat(64);
export const GENESIS_HEAD: ChainHead = { seq: 0, hash: GENESIS_HASH };

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** JSON with sorted keys and no whitespace, so equal values always give equal text. */
export function canonicalJson(value: JsonValue): string {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError("Canonical JSON cannot hold a non-finite number");
  }
  if (value === null || typeof value !== "object") {
    const text = JSON.stringify(value) as string | undefined;
    if (text === undefined) throw new TypeError("Canonical JSON cannot hold this type of value");
    return text;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as { readonly [key: string]: JsonValue };
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key] as JsonValue)}`);
  return `{${entries.join(",")}}`;
}

/** Replaces free text, which may hold personal data, with a marker and its length. */
export function redactText(text: string): JsonValue {
  return { redacted: true, length: text.length };
}

/**
 * seq|tenant|actor|role|action|target_type|target_id|payload_hash|prev_hash|created_at
 *
 * A "|" or "\" inside a field is escaped with "\". Otherwise actor "a|b" with role "c"
 * and actor "a" with role "b|c" would produce the same string and the same hash.
 */
export function canonicalEventString(event: Omit<AuditEvent, "hash" | "payload">): string {
  return [
    String(event.seq),
    event.tenant_id,
    event.actor,
    event.actor_role,
    event.action,
    event.target_type,
    event.target_id,
    event.payload_hash,
    event.prev_hash,
    event.created_at,
  ]
    .map((field) => field.replace(/[\\|]/g, "\\$&"))
    .join("|");
}

export type AuditDraft = Omit<AuditEvent, "seq" | "payload_hash" | "prev_hash" | "hash">;

async function sealEvent(head: ChainHead, draft: AuditDraft): Promise<AuditEvent> {
  const unsigned = {
    ...draft,
    seq: head.seq + 1,
    payload_hash: await sha256Hex(canonicalJson(draft.payload)),
    prev_hash: head.hash,
  };
  return { ...unsigned, hash: await sha256Hex(canonicalEventString(unsigned)) };
}

/** Numbers, links and hashes new events so that they follow the given head. */
export async function sealEvents(
  head: ChainHead,
  drafts: NonEmptyArray<AuditDraft>,
): Promise<NonEmptyArray<AuditEvent>> {
  const [firstDraft, ...rest] = drafts;
  const first = await sealEvent(head, firstDraft);
  const sealed: [AuditEvent, ...AuditEvent[]] = [first];
  let previous = first;
  for (const draft of rest) {
    previous = await sealEvent(previous, draft);
    sealed.push(previous);
  }
  return sealed;
}

/**
 * Recomputes a tenant's chain from seq 1. firstBadSeq is the first position that is
 * wrong or missing.
 *
 * Links alone cannot show that the newest events were deleted, so the chain is also
 * compared with a head recorded somewhere else. The check is only as trustworthy as
 * the place that head came from.
 *
 * The anchor is an older or equal head kept outside the database. The chain must still
 * contain it, which also catches a rewrite of both the events and the recorded head.
 */
export async function verifyChain(
  tenantId: string,
  events: readonly AuditEvent[],
  expectedHead: ChainHead,
  anchor?: ChainHead | null,
): Promise<ChainVerification> {
  let previous = GENESIS_HEAD;
  for (const event of events) {
    const seq = previous.seq + 1;
    const intact =
      event.seq === seq &&
      event.tenant_id === tenantId &&
      event.prev_hash === previous.hash &&
      event.payload_hash === (await sha256Hex(canonicalJson(event.payload))) &&
      event.hash === (await sha256Hex(canonicalEventString(event)));
    if (!intact) return { valid: false, firstBadSeq: seq };
    previous = { seq, hash: event.hash };
  }

  if (previous.seq !== expectedHead.seq) {
    return { valid: false, firstBadSeq: Math.min(previous.seq, expectedHead.seq) + 1 };
  }
  if (previous.hash !== expectedHead.hash) {
    // The links hold, so the chain was replaced or the head was changed. Neither says where.
    return { valid: false, firstBadSeq: Math.max(previous.seq, 1) };
  }
  if (anchor && anchor.seq > previous.seq) return { valid: false, firstBadSeq: previous.seq + 1 };
  if (anchor && anchor.seq > 0 && events[anchor.seq - 1]?.hash !== anchor.hash) {
    // Rewritten at or before the anchored event. The anchor alone cannot say where.
    return { valid: false, firstBadSeq: anchor.seq };
  }
  return { valid: true, firstBadSeq: null };
}
