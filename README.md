# Gatekeeper MCP

A remote MCP server on Cloudflare Workers. AI assistants can look up problems and propose fixes, but a different person must approve each one on a web page, and every step goes into a tamper-evident audit log.

**Status: Phase 2. The demo is offline.** It was deployed and tested on 26 December 2026, then its public addresses were switched off. You can run everything [locally](#quickstart).

| | |
|---|---|
| MCP endpoint (offline) | `https://gatekeeper-mcp.rubenmendoza.workers.dev/mcp` |
| Authorization server (offline) | `https://gatekeeper-auth.rubenmendoza.workers.dev` |

> **The demo sign-in has no password.** Anyone who can reach it can act as any demo user, which is why it is not left online. It shows how the controls work. It isn't ready for real data. See [Limitations](#limitations).

## Problem

An AI assistant that can look things up is useful. One that can also approve refunds is a risk. Gatekeeper lets an assistant propose a change, makes a different person decide it, and keeps a record that shows if anyone altered it.

The example is a fictional logistics team handling shipment exceptions. See the [discovery brief](docs/discovery-brief.md).

## Architecture

```mermaid
flowchart LR
    C["AI assistant<br/>(MCP client)"]
    P["Approver's browser"]
    subgraph CF["Cloudflare"]
        A["gatekeeper-auth<br/>sign-in, consent, tokens"]
        M["gatekeeper-mcp<br/>6 tools and approval page"]
        K1[("KV<br/>grants and sessions")]
        D[("D1<br/>exceptions, approvals,<br/>audit log")]
        K2[("KV<br/>copy of audit head")]
        A --- K1
        M --- D
        M --- K2
        M -- "validateToken()<br/>Service Binding" --> A
    end
    C -- "OAuth" --> A
    C -- "/mcp + access token" --> M
    P -- "sign in" --> A
    P -- "/approvals/:id" --> M
```

The Worker that issues tokens can't read the database, and the Worker that handles untrusted input can't issue tokens. [ADR 0001](docs/adr/0001-domain-first-and-two-workers.md) explains why there are two.

| Folder | Job |
|---|---|
| [src/domain](src/domain) | All the rules: access, approvals, confirmations, audit chain. No Cloudflare code |
| [src/store](src/store) | The same storage contract, on D1 |
| [src/workers/auth](src/workers/auth) | The authorization server and demo sign-in |
| [src/workers/mcp](src/workers/mcp) | The MCP endpoint and approval page. They translate HTTP, and leave decisions to the domain |
| [migrations](migrations) | Tables, constraints, triggers and invented demo data |

## Sign-in flow

1. The assistant calls `/mcp` without a token. It gets a 401 that points to the server's metadata.
2. The metadata names the authorization server. The assistant registers and opens the sign-in page, using PKCE.
3. The user picks a demo user. The consent page shows the app's name, where access will be sent, and each permission.
4. The assistant gets an access token that lasts 15 minutes and works only at `/mcp`. It gets a refresh token, for up to a day, only if the user allows it.

| Demo user | Role |
|---|---|
| Mara Quill | `viewer` |
| Theo Brandt | `operator` |
| Ines Varga | `approver` |

[Identity providers](docs/identity-providers.md) describes how to swap in GitHub or Cloudflare Access. Neither is built.

## Tool catalog

| Tool | viewer | operator | approver | Token scopes needed |
|---|---|---|---|---|
| `list_exceptions` | Yes | Yes | Yes | `mcp:read` |
| `get_exception` | Yes | Yes | Yes | `mcp:read` |
| `get_audit_log` | Yes | Yes | Yes | `mcp:read` |
| `verify_audit_chain` | Yes | Yes | Yes | `mcp:read` |
| `propose_action` | No | Yes | No | `mcp:read`, `mcp:write` |
| `decide_approval` | No | No | Yes, with a confirmation token | `mcp:read`, `mcp:approve` |

The role and the scopes must both allow a call. Every tool refuses fields it doesn't list. A reason can have at most 200 characters.

## Approval flow

```mermaid
sequenceDiagram
    participant O as Operator's assistant
    participant G as gatekeeper-mcp
    participant A as Approver's assistant
    participant H as Approver (person)
    O->>G: propose_action
    G-->>O: approval ID and page link
    A->>G: decide_approval, no token
    G-->>A: refused: confirmation_required
    H->>G: open the page, sign in, press Approve
    G-->>H: one-time token, valid 5 minutes
    H->>A: gives the token
    A->>G: decide_approval with the token
    G-->>A: resolved
```

- The proposer can't approve or reject their own action, even if their role changes.
- The token works once, for one approver, one approval and one decision.
- An MCP access token can't open the approval page. [ADR 0002](docs/adr/0002-human-confirmation-gate.md) explains how.

## Audit design

- **What is recorded:** every proposal, confirmation, decision and refused call by an identified user. Successful reads aren't.
- **How it is linked:** each event's hash covers its own fields and the previous event's hash, starting from 64 zeros.
- **What is hashed:** `seq|tenant|actor|role|action|target_type|target_id|payload_hash|prev_hash|created_at`, with any `|` or `\` inside a field escaped
- **What is left out:** a reason is replaced with its length. An ID that matches no record isn't saved, and neither are unknown fields.
- **Append-only:** database triggers refuse UPDATE and DELETE.
- **Simultaneous writes:** only one event can follow another. The loser of a race starts again on fresh data, up to 10 times, and then fails with nothing saved.
- **Deleted newest events:** the newest position is also kept in a separate row and in KV. `verify_audit_chain` compares all three.

[ADR 0003](docs/adr/0003-append-only-audit-log.md) has the details.

## Database

| Table | Holds | Rules the database enforces |
|---|---|---|
| `exceptions` | Shipment problems and their status | A pending exception must name its approval |
| `approvals` | Proposals and decisions | The decider can't be the proposer. One pending approval per exception |
| `confirmations` | Hashes of confirmation tokens | One per approver and approval |
| `audit_log` | Audit events | No UPDATE or DELETE. Must follow the head. `UNIQUE(tenant_id, prev_hash)` |
| `audit_head` | Each chain's newest position and hash | Only moves forward, one step at a time |

## Threat model

These are the main threats. The [full threat model](docs/threat-model.md) has 20, and lists what isn't covered. A test fails if a test name in either table doesn't exist.

| # | Threat | Control | Test |
|---|---|---|---|
| 1 | Unauthenticated access | 401 that points to the metadata | `answers 401 without a valid token, and points to the protected resource metadata` |
| 2 | Wrong scope | 403 that names the missing scopes, audited | `scope mismatch: answers 403 with the scopes to ask for, audits it and changes nothing` |
| 3 | Wrong role | Refused and audited | `role mismatch: refuses and audits it` |
| 4 | Self-approval | User IDs are compared, and the database repeats the check | `maker-checker: a proposer who became an approver can neither confirm nor decide` |
| 5 | AI model approves without a person | Needs a token from the web page | `an approver's MCP session alone cannot approve: the token is required` |
| 6 | Double execution | Single-use token and one decision per approval | `refuses a reused confirmation token, so a decision cannot run twice` |
| 7 | Audit tampering by UPDATE or DELETE | Database triggers | `triggers reject UPDATE, DELETE and INSERT OR REPLACE on audit_log` |
| 8 | Audit chain fork race | Unique key, head check and retry | `fork race: simultaneous writers retry and form one unbroken chain` |
| 9 | Deletion of the newest event | Head row and KV copy | `detects deletion of the newest event from the KV anchor when the head row was changed too` |
| 10 | Unknown or extra fields | Refused on every tool | `rejects an unknown field on every tool` |
| 11 | Context harvesting in the free-text reason | 200 characters, cleaned, never in the audit log | `refuses an oversized reason, or one with nothing visible, without repeating it`, `keeps the raw reason out of the audit_log table` |
| 12 | Secret leakage in logs | Fixed messages, hashed tokens | `stores no usable token, code or session, and logs none`, `never repeats a refused reason in the reply, the audit log or the console` |

## Results

Measured on 26 December 2026. The deployed checks were made while the demo was online.

| Check | Result |
|---|---|
| Automated tests | 208 of 208 passed |
| Domain rules and documentation checks, in Node | 148 |
| Authorization server, in the Workers runtime | 17 |
| MCP server, approval page and D1, in the Workers runtime with the real auth Worker | 43 |
| Signed-out request to the deployed endpoint | 401, with the correct metadata |
| Full demo flow against the deployed Workers | All 7 steps passed |
| MCP Inspector 2.20.0 against the local server | Listed all six tools. Signed out, it asked for sign-in |

These tests check the rules. They don't measure how well an AI model uses the tools, and no time saving is claimed, because neither has been measured.

## Quickstart

Needs Node 22 or newer. Nothing here needs a Cloudflare account or a secret.

1. Install: `npm install`
2. Create the local database: `npm run db:local`
3. Start the authorization server: `npm run dev:auth`
4. In a second terminal, start the MCP server: `npm run dev:mcp`
5. In a third, run the whole flow: `npm run demo -- http://localhost:8787/mcp`

To explore it yourself, connect an MCP client to `http://localhost:8787/mcp`.

Tests: `npm test`. Types: `npm run typecheck`.

## Deploy your own

1. Create the storage: `npx wrangler kv namespace create gatekeeper-oauth`, the same for `gatekeeper-audit-anchors`, and `npx wrangler d1 create gatekeeper-mcp`.
2. Put the three IDs and your own URLs in the `production` part of [wrangler.auth.jsonc](wrangler.auth.jsonc) and [wrangler.mcp.jsonc](wrangler.mcp.jsonc). The IDs aren't secrets: they are useless without access to the account. Set `workers_dev` to `true` in both files, because it is off here.
3. Run `npm run db:production`, then `npm run deploy:auth`, then `npm run deploy:mcp`. The order matters, because the MCP server binds to the authorization server.
4. Check it: `npm run demo -- https://<your MCP server>/mcp`

Each demo run resolves one of the six demo exceptions.

## Limitations

- **The demo sign-in proves nothing.** The human check is only as strong as the sign-in behind it. An AI agent that controls a browser could pick the approver too.
- **The model writes the decision reason,** and the approver doesn't see it on the page.
- **A reason can still carry up to 200 characters** of something it shouldn't. It is stored and shown to users in the same tenant.
- **No rate limits.** While the demo is online, anyone can fill it with proposals and refused calls.
- **Full account access beats the audit log.** The hashes use no secret key, and the copy in KV is in the same Cloudflare account.
- **The KV copy can lag** by a minute or so, and during that time it can miss a deletion.
- **Role changes take up to a day** to reach a connection that refreshes itself.
- **Verifying reads a tenant's whole log,** which will get slower as it grows.
- **`resolved` records a decision.** No refund or shipment is triggered.
