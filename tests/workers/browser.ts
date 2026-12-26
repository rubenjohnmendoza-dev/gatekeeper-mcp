import { base64Url, randomToken } from "../../src/workers/shared/http";

export const ISSUER = "https://auth.example.test";
export const MCP_URL = "https://mcp.example.test/mcp";
export const MCP_ORIGIN = new URL(MCP_URL).origin;
export const CLIENT_CALLBACK = "https://client.example.test/callback";

/** The code in vitest.config.ts, only for tests. */
export const ACCESS_CODE = "test-only-access-code";

export type Send = (request: Request) => Promise<Response>;

/** Gives a request an address. Each gets its own unless the test chose one, so limits stay apart. */
export function withAddress(request: Request, ip = randomAddress()): Request {
  if (request.headers.has("CF-Connecting-IP")) return request;
  const headers = new Headers(request.headers);
  headers.set("CF-Connecting-IP", ip);
  return new Request(request, { headers });
}

export function randomAddress(): string {
  return `10.${crypto.getRandomValues(new Uint8Array(3)).join(".")}`;
}

/** Just enough of a browser: it keeps cookies per site, sends Origin, and shows forms. */
export class Browser {
  readonly #send: Send;
  readonly #cookies = new Map<string, Map<string, string>>();

  constructor(send: Send) {
    this.#send = send;
  }

  get(url: string): Promise<Response> {
    return this.#request(url, { method: "GET" });
  }

  post(url: string, form: [string, string][], origin = new URL(url).origin): Promise<Response> {
    const headers = { Origin: origin };
    return this.#request(url, { method: "POST", headers, body: new URLSearchParams(form) });
  }

  cookie(url: string, name: string): string | undefined {
    return this.#jar(url).get(name);
  }

  setCookie(url: string, name: string, value: string): void {
    this.#jar(url).set(name, value);
  }

  #jar(url: string): Map<string, string> {
    const { host } = new URL(url);
    const jar = this.#cookies.get(host) ?? new Map<string, string>();
    this.#cookies.set(host, jar);
    return jar;
  }

  async #request(url: string, init: RequestInit): Promise<Response> {
    const jar = this.#jar(url);
    const headers = new Headers(init.headers);
    if (jar.size > 0) headers.set("Cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await this.#send(new Request(url, { ...init, headers, redirect: "manual" }));
    for (const line of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split("; ");
      const name = pair.slice(0, pair.indexOf("="));
      if (attributes.includes("Max-Age=0")) jar.delete(name);
      else jar.set(name, pair.slice(name.length + 1));
    }
    return response;
  }
}

export function locationOf(response: Response): string {
  const location = response.headers.get("Location");
  if (!location) throw new Error(`Expected a redirect, got ${response.status}`);
  return location;
}

export function hiddenField(html: string, name: string): string {
  const value = new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1];
  if (value === undefined) throw new Error(`The page has no ${name} field`);
  return value;
}

export async function registerClient(send: Send, metadata: object = {}): Promise<string> {
  const response = await send(
    new Request(`${ISSUER}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test assistant",
        redirect_uris: [CLIENT_CALLBACK],
        token_endpoint_auth_method: "none",
        ...metadata,
      }),
    }),
  );
  if (!response.ok) throw new Error(`Registration failed: ${response.status}`);
  return (await response.json<{ client_id: string }>()).client_id;
}

export interface AuthorizeRequest {
  readonly url: string;
  readonly clientId: string;
  readonly verifier: string;
}

export async function authorizeRequest(
  clientId: string,
  overrides: Record<string, string | null> = {},
): Promise<AuthorizeRequest> {
  const verifier = randomToken();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const params: Record<string, string | null> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLIENT_CALLBACK,
    resource: MCP_URL,
    scope: "mcp:read",
    state: "state-from-client",
    code_challenge: base64Url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    ...overrides,
  };
  const url = new URL(`${ISSUER}/authorize`);
  for (const [name, value] of Object.entries(params)) {
    if (value !== null) url.searchParams.set(name, value);
  }
  return { url: url.href, clientId, verifier };
}

export function enterCode(browser: Browser, signInUrl: string, code = ACCESS_CODE): Promise<Response> {
  const url = new URL(signInUrl);
  url.pathname = "/signin/access";
  return browser.post(url.href, [["code", code]]);
}

/** Opens an authorization URL, signs in if asked to, and returns the consent page. */
export async function openConsent(browser: Browser, url: string, userId: string): Promise<Response> {
  const first = await browser.get(url);
  if (first.status !== 303) return first;
  const signIn = locationOf(first);
  await enterCode(browser, signIn);
  const signedIn = await browser.post(signIn, [["user", userId]]);
  return browser.get(locationOf(signedIn));
}

/** Submits the consent form with these scopes ticked. */
export async function allow(browser: Browser, page: Response, scopes: string[]): Promise<Response> {
  const html = await page.text();
  return browser.post(`${ISSUER}/authorize`, [
    ["handle", hiddenField(html, "handle")],
    ["user", hiddenField(html, "user")],
    ...scopes.map((scope): [string, string] => ["scope", scope]),
    ["decision", "allow"],
  ]);
}

export function tokenRequest(
  send: Send,
  request: AuthorizeRequest,
  code: string,
  overrides: Record<string, string> = {},
): Promise<Response> {
  return send(
    new Request(`${ISSUER}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: request.clientId,
        redirect_uri: CLIENT_CALLBACK,
        code_verifier: request.verifier,
        resource: MCP_URL,
        ...overrides,
      }),
    }),
  );
}

export interface Tokens {
  readonly access_token: string;
  readonly refresh_token?: string;
  readonly scope: string;
  readonly expires_in: number;
}

/** The whole flow an MCP client and its user go through. */
export async function connect(send: Send, userId: string, scopes: string[]): Promise<Tokens> {
  const browser = new Browser(send);
  const request = await authorizeRequest(await registerClient(send), { scope: scopes.join(" ") });
  const page = await openConsent(browser, request.url, userId);
  const redirected = new URL(locationOf(await allow(browser, page, scopes)));
  const code = redirected.searchParams.get("code");
  if (!code) throw new Error("No authorization code was returned");
  return (await tokenRequest(send, request, code)).json<Tokens>();
}
