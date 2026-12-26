# ADR 0002: a person confirms each decision on a web page

- Status: accepted
- Date: 26 December 2026

## Context

After Phase 1, `decide_approval` checked that the caller was an approver and not the proposer. It couldn't tell the approver from the approver's AI model. Injected text could talk that model into approving, and the audit log would name the person.

## Decision

`decide_approval` needs a confirmation token, and only a web page can issue one.

1. The approver opens `/approvals/<id>` in a browser and signs in.
2. They see the exception, the proposed action and the reason, and press Approve or Reject.
3. The page shows a token once. They give it to their assistant.
4. The assistant calls `decide_approval` with the token. The decision and the used token are saved in the same transaction.

**The token** is 256 random bits, lasts five minutes and works once. It is bound to the tenant, approval, approver and decision, so a token for Reject can't approve. Confirming again replaces the earlier token. D1 stores only its SHA-256 hash.

**The page is its own OAuth resource.** An approver's model already holds an MCP access token, so that token must not open the page. Tokens are bound to one resource, and the page accepts only tokens for `/approvals`. The authorization server sends codes for that resource only to the page's own callback address, so an MCP client can't ask for one.

**The rule is in the domain.** `decideApproval()` takes the confirmation as an argument and fails without a valid one. An adapter can't forget the check.

## What it costs

- An extra step for the approver, on purpose.
- Copying a token by hand. It is clumsy, but it works with any MCP client.
- A third kind of token to explain.

## What it doesn't do

It proves that someone signed in as the approver and pressed the button. If signing in is easy to fake, so is the confirmation. The demo sign-in has no password, so in the demo this shows the mechanism only.

## Alternatives considered

- **MCP elicitation**, where the client asks the user a question. Rejected because the answer passes through the client, which this control is meant not to trust.
- **Deciding on the page, with no token.** Simpler, and a good choice if assistants don't need to take part. Rejected because the goal was to keep `decide_approval` as a tool while making it safe.
- **A client-side "are you sure?" prompt.** Rejected because many clients let users turn it off, and the server can't tell.
- **A longer-lived approval session for the model.** Rejected because one confirmation would then cover decisions the person never saw.
