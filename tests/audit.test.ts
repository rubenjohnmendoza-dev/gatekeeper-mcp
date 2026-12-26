import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canonicalEventString,
  canonicalJson,
  GENESIS_HASH,
  GENESIS_HEAD,
  redactText,
  sealEvents,
  sha256Hex,
  verifyChain,
  type AuditDraft,
} from "../src/domain/audit";
import type { AuditEvent, ChainHead, JsonValue } from "../src/domain/types";
import { NOW, OTHER_TENANT, TENANT } from "./fixtures";

function draft(n: number, tenantId = TENANT): AuditDraft {
  return {
    tenant_id: tenantId,
    actor: `user-${n}`,
    actor_role: "operator",
    action: "action_proposed",
    target_type: "approval",
    target_id: `apr-${n}`,
    payload: { exception_id: `exc-${n}` },
    created_at: NOW,
  };
}

async function chain(length: number, tenantId = TENANT): Promise<AuditEvent[]> {
  const drafts = Array.from({ length: length - 1 }, (_, i) => draft(i + 2, tenantId));
  return [...(await sealEvents(GENESIS_HEAD, [draft(1, tenantId), ...drafts]))];
}

function headOf(events: readonly AuditEvent[]): ChainHead {
  const last = events.at(-1);
  return last ? { seq: last.seq, hash: last.hash } : GENESIS_HEAD;
}

const INTACT = { valid: true, firstBadSeq: null };

describe("sha256Hex", () => {
  it("matches the published SHA-256 value for 'abc'", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("canonicalJson", () => {
  it("ignores key order at every level but keeps array order", () => {
    expect(canonicalJson({ b: { d: 1, c: null }, a: [2, 1] })).toBe('{"a":[2,1],"b":{"c":null,"d":1}}');
    expect(canonicalJson({ a: [2, 1], b: { c: null, d: 1 } })).toBe('{"a":[2,1],"b":{"c":null,"d":1}}');
  });

  it("refuses values that JSON would silently change or drop", () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalJson({ a: undefined } as unknown as JsonValue)).toThrow(TypeError);
  });
});

describe("canonicalEventString", () => {
  const event = {
    ...draft(1),
    seq: 1,
    payload_hash: "p".repeat(64),
    prev_hash: GENESIS_HASH,
  };

  it("joins the ten fields in the documented order", () => {
    expect(canonicalEventString(event)).toBe(
      `1|${TENANT}|user-1|operator|action_proposed|approval|apr-1|${"p".repeat(64)}|${GENESIS_HASH}|${NOW}`,
    );
  });

  it("gives different strings when a separator moves between fields", () => {
    const pairs: [Partial<typeof event>, Partial<typeof event>][] = [
      [{ tenant_id: "a|b", actor: "c" }, { tenant_id: "a", actor: "b|c" }],
      [{ tenant_id: "a\\", actor: "b" }, { tenant_id: "a", actor: "\\b" }],
      [{ tenant_id: "a\\|b", actor: "c" }, { tenant_id: "a\\", actor: "b|c" }],
    ];
    for (const [left, right] of pairs) {
      expect(canonicalEventString({ ...event, ...left })).not.toBe(
        canonicalEventString({ ...event, ...right }),
      );
    }
  });
});

describe("sealEvents", () => {
  it("starts from the genesis hash of 64 zeros and links each event to the one before", async () => {
    const [first, second, third] = await chain(3);
    expect(first).toMatchObject({ seq: 1, prev_hash: "0".repeat(64) });
    expect(second).toMatchObject({ seq: 2, prev_hash: first?.hash });
    expect(third).toMatchObject({ seq: 3, prev_hash: second?.hash });
  });

  it("produces hashes that a separate SHA-256 implementation reproduces", async () => {
    const [event] = await chain(1);
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const payloadHash = sha('{"exception_id":"exc-1"}');
    expect(event?.payload_hash).toBe(payloadHash);
    expect(event?.hash).toBe(
      sha(
        `1|${TENANT}|user-1|operator|action_proposed|approval|apr-1|${payloadHash}|${"0".repeat(64)}|${NOW}`,
      ),
    );
  });
});

describe("verifyChain", () => {
  it.each([0, 1, 2, 25])("accepts an untouched chain of %i events", async (length) => {
    const events = length === 0 ? [] : await chain(length);
    expect(await verifyChain(TENANT, events, headOf(events))).toEqual(INTACT);
  });

  const edits: [string, Partial<AuditEvent>][] = [
    ["seq", { seq: 7 }],
    ["tenant_id", { tenant_id: OTHER_TENANT }],
    ["actor", { actor: "user-x" }],
    ["actor_role", { actor_role: "approver" }],
    ["action", { action: "action_approved" }],
    ["target_type", { target_type: "tool" }],
    ["target_id", { target_id: "apr-x" }],
    ["payload", { payload: { exception_id: "exc-x" } }],
    ["payload_hash", { payload_hash: "a".repeat(64) }],
    ["prev_hash", { prev_hash: "a".repeat(64) }],
    ["hash", { hash: "a".repeat(64) }],
    ["created_at", { created_at: "2026-01-01T00:00:00.000Z" }],
  ];

  it("has an edit for every audit field", async () => {
    const [event] = await chain(1);
    expect(edits.map(([field]) => field).sort()).toEqual(Object.keys(event ?? {}).sort());
  });

  it.each(edits)("detects an edited %s and reports its position", async (_field, change) => {
    const events = await chain(5);
    const edited = events.map((event) => (event.seq === 3 ? { ...event, ...change } : event));
    expect(await verifyChain(TENANT, edited, headOf(events))).toEqual({
      valid: false,
      firstBadSeq: 3,
    });
  });

  it("detects an edited event whose own hash was recomputed", async () => {
    const events = await chain(4);
    const second = events[1] as AuditEvent;
    const forged = { ...second, actor: "user-x" };
    const resealed = { ...forged, hash: await sha256Hex(canonicalEventString(forged)) };
    const edited = events.map((event) => (event.seq === 2 ? resealed : event));
    // Event 2 is now consistent by itself, but event 3 still points at the original.
    expect(await verifyChain(TENANT, edited, headOf(events))).toEqual({
      valid: false,
      firstBadSeq: 3,
    });
  });

  it.each([
    ["first", 1],
    ["middle", 3],
  ])("detects a deleted %s event", async (_name, seq) => {
    const events = await chain(5);
    const remaining = events.filter((event) => event.seq !== seq);
    expect(await verifyChain(TENANT, remaining, headOf(events))).toEqual({
      valid: false,
      firstBadSeq: seq,
    });
  });

  it("refuses an intact chain that belongs to another tenant", async () => {
    const events = await chain(3, OTHER_TENANT);
    expect(await verifyChain(OTHER_TENANT, events, headOf(events))).toEqual(INTACT);
    expect(await verifyChain(TENANT, events, headOf(events))).toEqual({ valid: false, firstBadSeq: 1 });
  });

  it("detects swapped events", async () => {
    const [first, second, third] = (await chain(3)) as [AuditEvent, AuditEvent, AuditEvent];
    expect(await verifyChain(TENANT, [first, third, second], headOf([third]))).toEqual({
      valid: false,
      firstBadSeq: 2,
    });
  });

  it("detects a truncated chain by comparing it with the recorded head", async () => {
    const events = await chain(5);
    const cut = events.slice(0, 3);
    expect(await verifyChain(TENANT, cut, headOf(events))).toEqual({ valid: false, firstBadSeq: 4 });
    expect(await verifyChain(TENANT, [], headOf(events))).toEqual({ valid: false, firstBadSeq: 1 });
  });

  it("detects events added after the recorded head", async () => {
    const events = await chain(4);
    expect(await verifyChain(TENANT, events, headOf(events.slice(0, 2)))).toEqual({
      valid: false,
      firstBadSeq: 3,
    });
  });

  it("catches a fully rewritten chain only when the expected head was kept elsewhere", async () => {
    const original = await chain(3);
    const rewritten = [
      ...(await sealEvents(GENESIS_HEAD, [{ ...draft(1), actor: "user-x" }, draft(2), draft(3)])),
    ];
    // This is the documented limit of an unkeyed hash chain.
    expect(await verifyChain(TENANT, rewritten, headOf(rewritten))).toEqual(INTACT);
    expect((await verifyChain(TENANT, rewritten, headOf(original))).valid).toBe(false);
  });
});

describe("verifyChain with an anchor", () => {
  it("accepts an anchor that is equal to the head, older, or not recorded yet", async () => {
    const events = await chain(4);
    for (const anchor of [null, GENESIS_HEAD, headOf(events.slice(0, 2)), headOf(events)]) {
      expect(await verifyChain(TENANT, events, headOf(events), anchor)).toEqual(INTACT);
    }
  });

  it("detects a chain cut short even when the recorded head was changed to match", async () => {
    const events = await chain(5);
    const cut = events.slice(0, 3);
    expect(await verifyChain(TENANT, cut, headOf(cut))).toEqual(INTACT);
    expect(await verifyChain(TENANT, cut, headOf(cut), headOf(events))).toEqual({
      valid: false,
      firstBadSeq: 4,
    });
  });

  it("detects a chain that was fully rewritten together with its recorded head", async () => {
    const events = await chain(3);
    const rewritten = [
      ...(await sealEvents(GENESIS_HEAD, [{ ...draft(1), actor: "user-x" }, draft(2), draft(3)])),
    ];
    expect(await verifyChain(TENANT, rewritten, headOf(rewritten), headOf(events))).toEqual({
      valid: false,
      firstBadSeq: 3,
    });
  });
});

describe("redactText", () => {
  it("keeps only the length", () => {
    expect(redactText("Call Ana on 555-0100")).toEqual({ redacted: true, length: 20 });
  });
});
