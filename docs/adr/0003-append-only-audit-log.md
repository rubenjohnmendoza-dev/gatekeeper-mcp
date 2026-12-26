# ADR 0003: append-only audit log with a head kept elsewhere

- Status: accepted
- Date: 26 December 2026

## Context

Phase 1 defined a hash chain and a rule for storage: refuse a second event on the same previous event, and save a change and its event together or not at all. D1 has to keep that rule when several requests arrive at once. Two weaknesses also needed work:

- Nothing stopped an UPDATE or DELETE on the log.
- Links alone can't show that the newest events were deleted.

## Decision

**1. The database refuses edits.** Triggers reject every UPDATE and DELETE on `audit_log`.

**2. The database compares and swaps the head.** `audit_head` holds each tenant's newest position and hash. One trigger refuses an event that doesn't follow that head. Another moves the head in the same transaction. The first one also stops `INSERT OR REPLACE`, which would otherwise remove a row without firing the delete trigger.

**3. `UNIQUE(tenant_id, prev_hash)` stays as a second barrier.** The tenant is in the key because every tenant's first event has the same genesis `prev_hash`. With `prev_hash` alone, only one tenant could ever start a chain.

**4. The loser of a race starts again.** On a conflict, the service waits a short random time, reads everything again and works the change out from scratch. After 10 attempts it returns `write_conflict`. Nothing is saved and no event is written.

**5. A copy of the head goes to KV.** `verify_audit_chain` checks the events against the head row, and checks that the chain still contains the event named in KV. This catches someone who changes the events and the head row but not KV.

## Details that matter

- **The KV copy may be old, never wrong.** KV is eventually consistent and allows one write per second to a key. So the copy is treated as "the chain must contain this event", not "this is the newest event". An old copy can't cause a false alarm.
- **It is read before the events.** Read afterwards, it could be newer than the events and look like a deletion.
- **A failed copy doesn't fail the call.** The change is already saved, and reporting an error would invite a second attempt. A fixed warning is logged, and the next write records a newer copy.

## What it costs

- Every write is one D1 transaction plus one KV write.
- Writes within one tenant happen one at a time. That suits approvals and would not suit a busy event stream.
- Verifying reads the tenant's whole log.

## What it doesn't do

Someone with full access to the Cloudflare account can remove the triggers and change D1 and KV together. The tests do the first part, to show what the hashes and the KV copy still catch. Going further needs a signed head, or a copy outside the account.

## Alternatives considered

- **Head row only.** Rejected because one person with database access could change the events and the head together.
- **KV only.** Rejected because KV has no transactions, so it can't stop a fork.
- **A Durable Object per tenant.** It would remove the retries by putting writes in a queue. Rejected for now as an extra moving part, but it would be the next step if conflicts became common.
