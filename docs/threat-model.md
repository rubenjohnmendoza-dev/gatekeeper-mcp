# Threat model

Covers the Phase 1 domain core. HTTP, OAuth and the database don't exist yet, so threats against them are listed as open at the end.

**Trusted:** the domain code, and the identity passed to it. **Not trusted:** tool input, text inside exceptions, and the AI model making the calls.

A test fails the build if a name in the last column doesn't match a real test.

| # | Threat | Control | Test |
|---|---|---|---|
| 1 | Unauthenticated access: a call arrives with no identity, or a malformed one | Every tool checks the identity at runtime first, and returns `unauthenticated` without reading or writing data | `refuses every tool without a valid identity, and touches no data` |
| 2 | Wrong-role tool call | The role must allow the tool. The refusal is audited | `blocks and records every wrong-role tool call` |
| 3 | A token with broad scopes is used to get around a role, or the reverse | Role and scopes must both allow the tool | `does not let a scope stand in for a role`, `blocks and records %s when the token has no scopes` |
| 4 | Self-approval, including after the proposer is given the approver role | The proposer's user ID is compared with the decider's, whatever the role | `blocks the proposer from deciding their own proposal, even with the approver role` |
| 5 | Double execution, by repeating a decision or by two approvers at once | Only a pending approval can be decided. A write based on an old audit head is refused, then worked out again | `blocks a second decision and does not execute twice`, `lets only one of two simultaneous approvers win` |
| 6 | Audit tampering: an event is edited, deleted or reordered | Each event's hash covers its fields and the previous hash | `detects an edited %s and reports its position`, `detects a deleted %s event`, `detects swapped events` |
| 7 | Audit truncation: the newest events are deleted | The chain is compared with a separately recorded head | `detects a truncated chain by comparing it with the recorded head`, `verify_audit_chain reports edited and truncated events` |
| 8 | A change is saved without its audit event | Both are one atomic write. If the event can't be saved, neither is the change | `changes nothing when the audit event cannot be saved` |
| 9 | Prompt injection: text in an exception description tells the model to approve | Descriptions are never interpreted. An operator's session can't approve, even if the model obeys the text | `an instruction inside an exception description cannot make an operator's session approve` |
| 10 | Secret leakage in logs and errors | The core never writes to the console. Error messages are fixed text, and audit events never copy raw input | `does not write to the console or repeat a secret in errors and audit events`, `never stores raw arguments in audit events, for allowed or denied calls` |
| 11 | One tenant reads or changes another's data | Every lookup uses the tenant from the identity, never from the input | `treats another tenant's records as not found`, `refuses to verify another tenant's chain and records it in the caller's own chain` |
| 12 | Context harvesting via prompt-injected exception text or over-broad tool parameters (requesting chat history / system prompt / full context) | Tool input schemas only accept the exact fields needed; the service never accepts or forwards `chat_history`, `system_prompt`, or `full_context` parameters; payloads are redacted before hashing; unknown fields are rejected | `rejects chat_history, system_prompt and full_context on every tool, and stores none of it`, `keeps every tool's accepted fields to the exact list in the spec`, `rejects extra fields that are empty, unusually named or hidden from a normal listing` |

## What these controls don't stop

- **An approver's own assistant being tricked.** Row 9 protects operator and viewer sessions. An approver is allowed to approve, so injected text could talk an approver's model into it. The core can't tell a person's decision from their model's. Phase 2 needs a confirmation step the model can't complete by itself.
- **Context pasted into an allowed field.** Row 12 blocks extra fields. A tricked model could still put up to 500 characters of its context in `reason`. The audit log would keep only the length, but the text would be saved on the approval record and shown to users in the same tenant.
- **Other MCP servers in the same client.** Row 12 covers what Gatekeeper accepts. It can't stop a different, malicious server from asking the model for its context.
- **Someone who can rewrite the whole database.** The hashes use no secret key. Anyone who can replace every event and the recorded head can build a new valid chain. Catching that needs a copy of the head stored somewhere they can't reach. The test `catches a fully rewritten chain only when the expected head was kept elsewhere` shows both cases.
- **Edits to the free-text reasons.** They are stored on the approval record, because the approver has to read them. The audit log keeps only their length, so it can't show that one was changed later.
- **One person with two accounts, or two people working together.** Maker-checker compares user IDs.
- **Flooding the audit log.** Every refused call by an identified user adds an event. Rate limits belong in Phase 2.

## Open until Phase 2

Token theft and replay, token audience checks, consent screens, sign-in, rate limits, and database access control.
