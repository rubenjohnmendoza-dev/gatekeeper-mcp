# ADR 0004: an access code and rate limits protect the public demo

- Status: accepted
- Date: 26 December 2026

## Context

The first public version had a sign-in with no password and no rate limits. Anyone with the link could act as the approver or fill the database, so it was taken offline. It should be possible to show the demo to someone without leaving it open to everyone.

## Decision

**1. A shared access code comes before the demo users.**

- It is a Worker secret, `DEMO_ACCESS_CODE`. The script that creates it never prints it.
- It fails closed. If the code is missing or shorter than 16 characters, nobody can sign in and no token is accepted. Wrangler also refuses to deploy without it.
- Passes, sessions and tokens are tied to the code by an HMAC. Changing the code ends all of them, with no list to clean up.

**2. Attempts at the code have a strict limit.** A Durable Object for each address counts them, and allows 10 a minute worldwide. It handles one call at a time, so many guesses at once can't slip through. It deletes its data when the minute ends.

**3. Everything else has a flood limit.** Cloudflare's rate limiting binding allows 60 requests a minute for each route on the authorization server, and 120 on the MCP endpoint and the approval page. It runs before any token check. [Cloudflare's documentation](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) says it is approximate and counts separately in each location, and points to Durable Objects for strict limits.

## What was measured

On the deployed Workers, on 26 December 2026, from one address over one connection, with `npm run check-limits`:

| Route | Limit | Let through | First refusal |
|---|---|---|---|
| Access code | 10 | 10 | Request 11 |
| `/mcp` | 120 | 139 | Request 125 |
| `/signin` | 60 | 68 | Request 63 |

An earlier test seemed to show that the binding let far too many requests through. The test was wrong: the internet connection it ran on used at least three public addresses, and each has its own limit. `check-limits` now sends everything over one connection and confirms that the address didn't change.

## What it costs

- Visitors have to ask for the code.
- One more moving part, the Durable Object.
- People who share an address share its limits.

## What it doesn't do

- It doesn't prove who anyone is. See [identity providers](../identity-providers.md).
- It doesn't stop someone who has many addresses. The code has about 123 bits of randomness, so guessing it isn't realistic even without a limit.

## Alternatives considered

- **The rate limiting binding for everything.** Simpler. Rejected for the access code because it is approximate and has no worldwide count.
- **Counting in KV.** Rejected because KV is eventually consistent, so quick guesses wouldn't be counted in time.
- **Counting in D1.** It would be exact, but every request in a flood would write to the main database. The authorization server also has no database access, on purpose.
- **Cloudflare Access in front of the demo.** It would add real identity. Not chosen because it needs account settings that weren't built or tested here.
