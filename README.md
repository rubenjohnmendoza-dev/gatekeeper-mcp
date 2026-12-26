# Gatekeeper MCP

A remote MCP server on Cloudflare Workers. AI assistants can look up problems and propose fixes, but a different person must approve each one on a web page, and every step goes into a tamper-evident audit log.

**Status: working demo** with invented data. The live version needs an access code, which you can ask me for. You can also run everything [locally](#quickstart) without an account.

| | |
|---|---|
| MCP endpoint | `https://gatekeeper-mcp.rubenmendoza.workers.dev/mcp` |
| Authorization server | `https://gatekeeper-auth.rubenmendoza.workers.dev` |

> **The access code decides who can use the demo, not who they are.** Anyone who has it can pick any demo user. It isn't ready for real data. See [Limitations](#limitations).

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
| [src/workers/auth](src/workers/auth) | The authorization server, access gate and demo sign-in |
| [src/workers/mcp](src/workers/mcp) | The MCP endpoint and approval page. They translate HTTP, and leave decisions to the domain |
| [src/demo](src/demo) | The demo reset |
| [migrations](migrations) | Tables, constraints, triggers and invented demo data |

## Sign-in flow

1. The assistant calls `/mcp` without a token. It gets a 401 that points to the server's metadata.
2. The metadata names the authorization server. The assistant registers and opens the sign-in page, using PKCE.
3. The user enters the demo access code. Until it is right, the page doesn't show the demo users.
4. The user picks a demo user. The consent page shows the app's name, where access will be sent, and each permission.
5. The assistant gets an access token that lasts 15 minutes and works only at `/mcp`. It gets a refresh token, for up to a day, only if the user allows it.

| Demo user | Role |
|---|---|
| Mara Quill | `viewer` |
| Theo Brandt | `operator` |
| Ines Varga | `approver` |

The access code is a Worker secret. Without one, nobody can sign in and no token is accepted. Changing it ends every session and token.

**What protects the demo today** is the access code, the demo sign-in and the rate limits. [Identity providers](docs/identity-providers.md) describes how to swap in GitHub or Cloudflare Access. Neither is built.

### Rate limits

| Requests from one address | Limit per minute |
|---|---|
| Access code attempts | 10 |
| `/signin`, `/authorize`, `/oauth/token`, `/oauth/register`, and everything else on the authorization server | 60 each |
| `/mcp` | 120 |
| The approval page | 120 |

Over the limit, the answer is 429 with `Retry-After`. One IPv6 /64 network counts as one address.

- **The access code limit is strict.** A Durable Object counts every attempt, worldwide.
- **The others are approximate.** They use Cloudflare's rate limiting binding, which counts separately in each location. They limit floods, and are not meant to be exact. [ADR 0004](docs/adr/0004-demo-access-and-rate-limits.md) has the measurements.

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

These are the main threats. The [full threat model](docs/threat-model.md) has 23, and lists what isn't covered. A test fails if a test name in either table doesn't exist.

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
| 13 | Strangers use the public demo | Access code before user choice, closed if unset | `hides the demo users until the correct access code is entered`, `fails closed when the access code is unset or too short` |
| 14 | Guessing and flooding | Rate limits for each address and route | `access code guesses get 429 after exactly 10 in a minute, even all at once or if the next is right`, `the MCP endpoint gets 429 after 120 requests in a minute, before the token is checked` |

## Results

Measured on 26 December 2026.

| Check | Result |
|---|---|
| Automated tests | 226 of 226 passed |
| Domain rules and documentation checks, in Node | 148 |
| Authorization server, in the Workers runtime | 29 |
| MCP server, approval page and D1, in the Workers runtime with the real auth Worker | 49 |
| Sabotage checks: controls broken on purpose, one at a time | 59 of 59 caught by a test |
| Signed-out request to the deployed endpoint | 401, with the correct metadata. Also seen in a browser |
| Access gate on the deployed Workers | Demo users stay hidden, and a wrong code is refused |
| Audit log in the deployed database | UPDATE and DELETE are both refused |
| Full flow, from proposal to approval, on the deployed Workers | Passed before the access code was added. **Not repeated since** |
| Full flow with the access code | Passed on the local servers |
| Repeated requests to the deployed Workers | 429 after 10 access code attempts. `/mcp` let 139 through against a limit of 120, and `/signin` 68 against 60 |
| MCP Inspector 2.20.0 against the local server | Listed all six tools. Signed out, it asked for sign-in |

**What is not verified live:** entering the correct access code on the deployed site, and the full flow after it. The one attempt stopped at a network timeout on the test computer. The demo script now tries again when a connection can't be opened.

These tests check the rules. They don't measure how well an AI model uses the tools, and no time saving is claimed, because neither has been measured.

## Quickstart

Needs Node 22 or newer. Nothing here needs a Cloudflare account.

1. Install: `npm install`
2. Create a local access code, saved in `.dev.vars`: `npm run access-code:local`
3. Create the local database: `npm run db:local`
4. Start the authorization server: `npm run dev:auth`
5. In a second terminal, start the MCP server: `npm run dev:mcp`
6. In a third, run the whole flow: `npm run demo -- http://localhost:8787/mcp`

To explore it yourself, connect an MCP client to `http://localhost:8787/mcp`.

| Command | What it does |
|---|---|
| `npm test` | Runs every test |
| `npm run typecheck` | Checks the types |
| `npm run sabotage` | Breaks each control in a copy and checks that a test notices. Takes about two minutes |
| `npm run check-limits -- <MCP URL>` | Sends too many requests to running Workers and shows when 429 begins |
| `npm run demo:reset` | Reopens the six demo exceptions. Add `-- --production` for the deployed demo |

**The reset keeps history.** It never deletes audit events. It adds a `demo_reset` event for each exception it reopens, closes open proposals, and records the audit head again. If the audit chain doesn't verify, it refuses to run, so it can't hide tampering.

## Deploy your own

1. Create the storage: `npx wrangler kv namespace create gatekeeper-oauth`, the same for `gatekeeper-audit-anchors`, and `npx wrangler d1 create gatekeeper-mcp`.
2. Put the three IDs and your own URLs in the `production` part of [wrangler.auth.jsonc](wrangler.auth.jsonc) and [wrangler.mcp.jsonc](wrangler.mcp.jsonc). The IDs aren't secrets: they are useless without access to the account.
3. Run `npm run db:production`.
4. Set the access code: `npm run access-code:production`. It is never shown. A copy goes in `.gatekeeper` in your home folder, outside the repository. Add `-- --rotate` to replace it.
5. Run `npm run deploy:auth`, then `npm run deploy:mcp`. The order matters, because the MCP server binds to the authorization server.
6. Check it: `npm run demo -- https://<your MCP server>/mcp`. Add `--signed-out` for only the checks that need no access code.

Each demo run resolves one of the six demo exceptions. To close the demo quickly, run `npx wrangler secret delete DEMO_ACCESS_CODE --env production --config wrangler.auth.jsonc`.

## Limitations

- **The demo sign-in proves nothing about identity.** The human check is only as strong as the sign-in behind it. An AI agent that controls a browser and has the access code could pick the approver too.
- **The access code is shared.** Anyone can pass it on, and it can't be withdrawn from one person without changing it for all.
- **The model writes the decision reason,** and the approver doesn't see it on the page.
- **A reason can still carry up to 200 characters** of something it shouldn't. It is stored and shown to users in the same tenant.
- **Flood limits are approximate.** Someone with many addresses can send more, and anyone with the code can still fill the demo with proposals.
- **Full account access beats the audit log.** The hashes use no secret key, and the copy in KV is in the same Cloudflare account.
- **The KV copy can lag** by a minute or so, and during that time it can miss a deletion.
- **Role changes take up to a day** to reach a connection that refreshes itself.
- **Verifying reads a tenant's whole log,** which will get slower as it grows.
- **`resolved` records a decision.** No refund or shipment is triggered.
