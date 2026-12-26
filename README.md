# Gatekeeper MCP

An authenticated remote MCP server on Cloudflare Workers that enforces role-based tool access, human approval for state-changing actions, and a tamper-evident audit trail.

**Status: Phase 1 of the build.** The domain core and its tests are done. There is no server, sign-in, database or deployment yet, so nothing here can be connected to an AI assistant today.

## Problem

An AI assistant that can look things up is useful. One that can also approve refunds is a risk. Gatekeeper lets an assistant propose a change, makes a different user decide it, and keeps a record that shows if anyone altered it.

The example is a fictional logistics team handling shipment exceptions. All data is invented. See the [discovery brief](docs/discovery-brief.md).

## Architecture

Built so far:

| File | Job |
|---|---|
| [types.ts](src/domain/types.ts) | Shared types, constants and error messages |
| [policy.ts](src/domain/policy.ts) | Which roles and scopes allow which tools |
| [approval.ts](src/domain/approval.ts) | The approval state machine |
| [audit.ts](src/domain/audit.ts) | Hashing and chain verification |
| [store.ts](src/domain/store.ts) | The storage contract, and an in-memory version for tests |
| [service.ts](src/domain/service.ts) | The six tools: check access, apply the rules, save the change and its audit event together |

Phase 2 is planned as two Workers, one for sign-in and tokens and one for the tools. [ADR 0001](docs/adr/0001-domain-first-and-two-workers.md) explains why.

## Threat model

[docs/threat-model.md](docs/threat-model.md) links each threat to a control and a named test, and lists what isn't covered. The [terminology notes](docs/terminology-notes.md) explain which industry terms fit this project and which don't.

## Quickstart

Needs Node 20 or newer.

1. Install: `npm install`
2. Test: `npm test`
3. Check types: `npm run typecheck`

## Tool catalog

| Tool | viewer | operator | approver | Token scopes needed |
|---|---|---|---|---|
| `list_exceptions` | Yes | Yes | Yes | `mcp:read` |
| `get_exception` | Yes | Yes | Yes | `mcp:read` |
| `get_audit_log` | Yes | Yes | Yes | `mcp:read` |
| `verify_audit_chain` | Yes | Yes | Yes | `mcp:read` |
| `propose_action` | No | Yes | No | `mcp:read`, `mcp:write` |
| `decide_approval` | No | No | Yes | `mcp:read`, `mcp:approve` |

The role and the scopes must both allow a call.

## Approval flow

```mermaid
stateDiagram-v2
    open --> pending_approval: operator proposes
    pending_approval --> resolved: approver approves
    pending_approval --> open: approver rejects
    resolved --> [*]
```

- The user who proposed an action can't approve or reject it, even if their role changes.
- An approval can be decided once.
- `get_exception` shows the pending approval, which is where an approver finds its ID.

## Audit design

- **What is recorded:** every proposal, decision and refused call by an identified user. Successful reads aren't.
- **How it is linked:** each event's hash covers its own fields and the previous event's hash, starting from 64 zeros.
- **What is hashed:** `seq|tenant|actor|role|action|target_type|target_id|payload_hash|prev_hash|created_at`, with any `|` or `\` inside a field escaped
- **What is left out:** free text is replaced with its length, and an ID that matches no record isn't saved.
- **Unknown fields:** a call with any field its tool doesn't list, such as `chat_history`, is refused and recorded without the field's name or value.
- **How it is checked:** `verify_audit_chain` recomputes everything from event 1, compares it with the recorded head, and returns the first bad position.
- **Simultaneous writes:** if two calls build on the same event, one is refused and worked out again from fresh data. This prevents forks and double execution.

## Eval results

Not measured yet.

## Limitations

- Nothing is deployed, and the only store is in memory.
- The core checks who is calling, not whether a person or their AI model made the decision. Phase 2 needs a confirmation step for approvers.
- The audit chain has no secret key, so someone who can rewrite the whole database can build a new valid chain.
- Verifying reads a tenant's whole audit log, which will get slower as it grows.
- `resolved` records a decision. No refund or shipment is triggered.
