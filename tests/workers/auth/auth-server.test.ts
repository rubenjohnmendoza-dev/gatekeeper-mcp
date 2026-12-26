import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  allow,
  authorizeRequest,
  Browser,
  CLIENT_CALLBACK,
  connect,
  hiddenField,
  ISSUER,
  locationOf,
  MCP_ORIGIN,
  MCP_URL,
  openConsent,
  registerClient,
  tokenRequest,
  type Tokens,
  withAddress,
  enterCode,
} from "../browser";
import type { AuthServerBinding } from "../../../src/workers/shared/contract";

const worker = (exports as unknown as { default: AuthServerBinding & Fetcher }).default;
const { OAUTH_KV } = env as unknown as { OAUTH_KV: KVNamespace };
const send = (request: Request) => worker.fetch(withAddress(request));
const errorIn = (response: Response) => new URL(locationOf(response)).searchParams.get("error");

afterEach(() => {
  vi.useRealTimers();
});

async function kvContents(): Promise<string> {
  const { keys } = await OAUTH_KV.list();
  const values = await Promise.all(keys.map(({ name }) => OAUTH_KV.get(name)));
  return JSON.stringify([keys, values]);
}

describe("authorization server metadata", () => {
  it("advertises S256 PKCE only, its scopes and both ways to identify a client", async () => {
    const response = await send(new Request(`${ISSUER}/.well-known/oauth-authorization-server`));
    expect(await response.json()).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:read", "mcp:write", "mcp:approve", "offline_access", "approval:confirm"],
      client_id_metadata_document_supported: true,
      registration_endpoint: `${ISSUER}/oauth/register`,
    });
  });
});

describe("OAuth flow with the demo identity provider", () => {
  it("full OAuth flow: sign in, consent, code, token bound to the user and the MCP server", async () => {
    const tokens = await connect(send, "demo-operator", ["mcp:read", "mcp:write"]);

    expect(tokens).toMatchObject({ scope: "mcp:read mcp:write", expires_in: 900 });
    expect(await worker.validateToken(MCP_URL, tokens.access_token)).toMatchObject({
      props: { userId: "demo-operator", tenantId: "northwind-freight", role: "operator" },
      audience: MCP_URL,
      scope: ["mcp:read", "mcp:write"],
    });
  });

  it("offers exactly three demo users, one for each role", async () => {
    const browser = new Browser(send);
    await enterCode(browser, `${ISSUER}/signin`);
    const html = await (await browser.get(`${ISSUER}/signin`)).text();
    const users = [...html.matchAll(/name="user" value="([^"]+)"/g)].map((match) => match[1]);
    expect(users).toEqual(["demo-viewer", "demo-operator", "demo-approver"]);
  });

  it("the consent page shows the client name, hostname, scopes and user, safely escaped", async () => {
    const clientId = await registerClient(send, { client_name: `<script>alert("x")</script>` });
    const { url } = await authorizeRequest(clientId);
    const page = await openConsent(new Browser(send), url, "demo-operator");
    const html = await page.text();

    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).not.toContain("<script");
    expect(html).toContain("<dt>Access is sent to</dt><dd>client.example.test</dd>");
    expect(html).toContain("Theo Brandt (operator)");
    // What the client asked for is ticked. The rest of the role's scopes are offered unticked.
    expect(html).toContain('value="mcp:read" checked');
    expect(html).toContain('value="mcp:write">');
    expect(html).not.toContain("mcp:approve");
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("returns the client's state and the issuer, and reports a denial", async () => {
    const browser = new Browser(send);
    const { url } = await authorizeRequest(await registerClient(send));
    const html = await (await openConsent(browser, url, "demo-viewer")).text();
    const denied = await browser.post(`${ISSUER}/authorize`, [
      ["handle", hiddenField(html, "handle")],
      ["decision", "deny"],
    ]);
    const target = new URL(locationOf(denied));
    expect(target.origin + target.pathname).toBe(CLIENT_CALLBACK);
    expect(Object.fromEntries(target.searchParams)).toMatchObject({
      error: "access_denied",
      state: "state-from-client",
      iss: ISSUER,
    });
  });

  it("refuses a redirect URI that was not registered, without redirecting to it", async () => {
    const clientId = await registerClient(send);
    for (const uri of ["https://evil.example.test/callback", `${CLIENT_CALLBACK}/extra`]) {
      const { url } = await authorizeRequest(clientId, { redirect_uri: uri });
      const response = await new Browser(send).get(url);
      expect(response.status).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
    }
  });

  it("requires PKCE with S256", async () => {
    const clientId = await registerClient(send);
    for (const overrides of [
      { code_challenge: null, code_challenge_method: null },
      { code_challenge_method: "plain" },
    ]) {
      const { url } = await authorizeRequest(clientId, overrides);
      expect(errorIn(await new Browser(send).get(url))).toBe("invalid_request");
    }
  });

  it("refuses a wrong PKCE verifier, a reused code and another resource", async () => {
    const browser = new Browser(send);
    const request = await authorizeRequest(await registerClient(send));
    const newCode = async () => {
      const page = await openConsent(browser, request.url, "demo-viewer");
      const target = new URL(locationOf(await allow(browser, page, ["mcp:read"])));
      return target.searchParams.get("code") ?? "";
    };
    const wrongVerifier = await tokenRequest(send, request, await newCode(), {
      code_verifier: "x".repeat(43),
    });
    expect([wrongVerifier.status, await wrongVerifier.json()]).toMatchObject([
      400,
      { error: "invalid_grant" },
    ]);
    const wrongResource = await tokenRequest(send, request, await newCode(), {
      resource: `${MCP_ORIGIN}/approvals`,
    });
    expect(await wrongResource.json()).toMatchObject({ error: "invalid_target" });

    const code = await newCode();
    expect((await tokenRequest(send, request, code)).status).toBe(200);
    expect(await (await tokenRequest(send, request, code)).json()).toMatchObject({
      error: "invalid_grant",
    });
  });

  it("access tokens expire after 15 minutes", async () => {
    const { access_token } = await connect(send, "demo-viewer", ["mcp:read"]);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start + 14 * 60 * 1000 });
    expect(await worker.validateToken(MCP_URL, access_token)).not.toBeNull();
    vi.setSystemTime(start + 15 * 60 * 1000 + 1000);
    expect(await worker.validateToken(MCP_URL, access_token)).toBeNull();
  });

  it("gives a refresh token only for offline_access, and rotates it", async () => {
    expect((await connect(send, "demo-operator", ["mcp:read"])).refresh_token).toBeUndefined();

    const browser = new Browser(send);
    const request = await authorizeRequest(await registerClient(send));
    const scopes = ["mcp:read", "mcp:write", "offline_access"];
    const page = await openConsent(browser, request.url, "demo-operator");
    const code = new URL(locationOf(await allow(browser, page, scopes))).searchParams.get("code");
    const first = await (await tokenRequest(send, request, code ?? "")).json<Tokens>();
    const refresh = (token = "") =>
      send(
        new Request(`${ISSUER}/oauth/token`, {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: token,
            client_id: request.clientId,
          }),
        }),
      );

    const second = await (await refresh(first.refresh_token)).json<Tokens>();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(await worker.validateToken(MCP_URL, second.access_token)).toMatchObject({
      props: { role: "operator" },
    });
    // The library accepts the previous token until the new one has been used, for lost replies.
    expect((await refresh(second.refresh_token)).status).toBe(200);
    expect(await (await refresh(first.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
  });
});

describe("what a user can grant", () => {
  it("refuses a scope the user's role does not have, even if the form is edited", async () => {
    const browser = new Browser(send);
    const { url } = await authorizeRequest(await registerClient(send), { scope: "mcp:approve" });
    const page = await openConsent(browser, url, "demo-operator");
    const response = await allow(browser, page, ["mcp:read", "mcp:approve"]);
    expect(response.status).toBe(403);
    expect(response.headers.get("Location")).toBeNull();
  });

  it("no MCP client can get a token for the approval page", async () => {
    const approvals = { resource: `${MCP_ORIGIN}/approvals`, scope: "approval:confirm" };
    const clientId = await registerClient(send);
    const { url } = await authorizeRequest(clientId, approvals);
    expect((await openConsent(new Browser(send), url, "demo-approver")).status).toBe(403);

    // Nor can the page's scope be added to an ordinary MCP token.
    const browser = new Browser(send);
    const ordinary = await authorizeRequest(clientId);
    const page = await openConsent(browser, ordinary.url, "demo-approver");
    expect((await allow(browser, page, ["mcp:read", "approval:confirm"])).status).toBe(403);
  });

  it("only an approver can sign in to the approval page", async () => {
    const { url } = await authorizeRequest(await worker.approvalPageClientId(), {
      redirect_uri: `${MCP_ORIGIN}/approvals/callback`,
      resource: `${MCP_ORIGIN}/approvals`,
      scope: "approval:confirm",
    });
    expect((await openConsent(new Browser(send), url, "demo-operator")).status).toBe(403);
    const page = await openConsent(new Browser(send), url, "demo-approver");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("This is Gatekeeper's own page.");
  });
});

describe("forged and stale forms", () => {
  it("refuses sign-in and consent forms sent from another site", async () => {
    const browser = new Browser(send);
    const { url } = await authorizeRequest(await registerClient(send));
    const evil = "https://evil.example.test";
    const signIn = await browser.post(`${ISSUER}/signin`, [["user", "demo-approver"]], evil);
    expect([signIn.status, signIn.headers.get("Set-Cookie")]).toEqual([403, null]);

    const html = await (await openConsent(browser, url, "demo-approver")).text();
    const form: [string, string][] = [
      ["handle", hiddenField(html, "handle")],
      ["user", "demo-approver"],
      ["scope", "mcp:read"],
      ["decision", "allow"],
    ];
    expect((await browser.post(`${ISSUER}/authorize`, form, evil)).status).toBe(403);
    // The same form from a different browser, which doesn't have the first one's cookies.
    expect((await new Browser(send).post(`${ISSUER}/authorize`, form)).status).toBe(400);
  });

  it("refuses a consent form if the signed-in user changed after it was opened", async () => {
    const browser = new Browser(send);
    const { url } = await authorizeRequest(await registerClient(send));
    const page = await openConsent(browser, url, "demo-viewer");
    await browser.post(`${ISSUER}/signin`, [["user", "demo-approver"]]);
    expect((await allow(browser, page, ["mcp:read"])).status).toBe(400);
  });

  it("ends a demo session after an hour, and ignores an invented session cookie", async () => {
    const browser = new Browser(send);
    const { url } = await authorizeRequest(await registerClient(send));
    expect((await openConsent(browser, url, "demo-viewer")).status).toBe(200);
    expect((await browser.get(url)).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60 * 60 * 1000 + 1000 });
    expect(locationOf(await browser.get(url))).toContain("/signin?");
    vi.useRealTimers();

    // The same again with the access code entered later, so that only the session is too old.
    const start = Date.now();
    const late = new Browser(send);
    await openConsent(late, url, "demo-viewer");
    vi.useFakeTimers({ toFake: ["Date"], now: start + 30 * 60 * 1000 });
    await enterCode(late, `${ISSUER}/signin`);
    expect((await late.get(url)).status).toBe(200);
    vi.setSystemTime(start + 61 * 60 * 1000);
    expect(locationOf(await late.get(url))).toContain("/signin?");
    expect(await (await late.get(`${ISSUER}/signin`)).text()).toContain("demo-viewer");
    vi.useRealTimers();

    const forged = new Browser(send);
    await enterCode(forged, `${ISSUER}/signin`);
    forged.setCookie(ISSUER, "__Host-gatekeeper-session", "demo-approver");
    expect(locationOf(await forged.get(url))).toContain("/signin?");
  });
});

describe("secrets at rest and in logs", () => {
  it("stores no usable token, code or session, and logs none", async () => {
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const browser = new Browser(send);
    const request = await authorizeRequest(await registerClient(send));
    const page = await openConsent(browser, request.url, "demo-operator");
    const scopes = ["mcp:read", "offline_access"];
    const code = new URL(locationOf(await allow(browser, page, scopes))).searchParams.get("code");
    const tokens = await (await tokenRequest(send, request, code ?? "")).json<Tokens>();
    // Two failures, which are the calls most likely to be logged with their input.
    await tokenRequest(send, request, code ?? "");
    await tokenRequest(send, request, "invented-code-value");

    const session = browser.cookie(ISSUER, "__Host-gatekeeper-session");
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    vi.restoreAllMocks();
    const stored = await kvContents();
    expect(logged).toContain("invalid_grant");
    for (const secret of [tokens.access_token, tokens.refresh_token, code, session]) {
      expect(secret).toBeTruthy();
      expect(stored).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
    expect(logged).not.toContain("invented-code-value");
  });
});
