# Using a real identity provider

The demo is protected by a shared access code, a demo sign-in and rate limits. The access code limits who gets in, but the sign-in in [demo-idp.ts](../src/workers/auth/demo-idp.ts) proves nothing about who someone is. This page describes how to replace it. **Neither option below has been built or tested here**, because both need secrets or account settings.

## What to replace

The authorization server uses one small interface:

```ts
interface IdentityProvider {
  currentUser(request: Request): Promise<User | null>;
  handleSignIn(request: Request): Promise<Response>;
}
```

A replacement must return a stable, opaque `userId`, a tenant and one of the three roles. The user ID is written to the audit log, so don't use an email address. Consent, PKCE, tokens, the approval page and the tools stay the same.

Decide roles on your side, from a table keyed by the provider's user ID. Never take a role from something the user can edit, such as a profile field. A user who isn't in the table must be refused.

## Option 1: GitHub OAuth

1. Register a GitHub OAuth app with the callback `<ISSUER>/signin/callback`.
2. Store its secret with `wrangler secret put GITHUB_CLIENT_SECRET --env production --config wrangler.auth.jsonc`. Never put it in a config file.
3. In `handleSignIn`, redirect to GitHub with a random `state` and a PKCE challenge. Keep both in a short-lived `__Host-` cookie, together with the authorization request to go back to.
4. In the callback, check `state`, exchange the code, and read the user's numeric ID. Logins can be renamed, IDs can't.
5. Look the ID up in the role table, then create the same session the demo creates.

Require two-factor sign-in in the GitHub organization, because an approver's sign-in is what makes the confirmation page mean something.

The OAuth library also has `beginUpstream()` and `finishUpstream()` for this. They run after consent. Gatekeeper's consent page lists the scopes a role can have, so it needs to know the user first.

## Option 2: Cloudflare Access

1. Put the sign-in path behind an Access application. The token, registration and metadata endpoints must stay public, or MCP clients can't connect.
2. In `currentUser`, verify the `Cf-Access-Jwt-Assertion` header on every request: signature against your team's public keys, issuer, audience and expiry. Don't trust the header just because it is present.
3. Map the verified `sub` claim to a role.

Access can require multi-factor sign-in for the approver group by policy.

## Before using either for real

- Remove `DEMO_USERS` and the access gate in `access-gate.ts`, and test that a demo user ID can no longer sign in.
- Shorten how long a role is trusted, by checking it again when a token is refreshed.
- Review the rate limits. Limits for each user fit a real sign-in better than limits for each address.
