import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
  type AuthRequest,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { env, WorkerEntrypoint } from "cloudflare:workers";
import { scopesForRole } from "../../domain/policy";
import { CONFIRM_SCOPE, SCOPES } from "../../domain/types";
import { approvalUrls, type AuthProps, type AuthServerBinding } from "../shared/contract";
import { escapeHtml, htmlPage, messagePage } from "../shared/html";
import { isSameOriginPost, redirect } from "../shared/http";
import { clientKey, refuseIfTooMany, tooManyRequests } from "../shared/rate-limit";
import { AccessGate } from "./access-gate";
import type { AttemptCounter } from "./attempt-counter";
import { ACCESS_PATH, DemoIdp, type User } from "./demo-idp";

export interface AuthEnv {
  OAUTH_KV: KVNamespace;
  /** This Worker's own URL. */
  ISSUER: string;
  /** The MCP endpoint's exact URL. Tokens are bound to it. */
  MCP_SERVER_URL: string;
  /** A secret. The demo is closed without it. */
  DEMO_ACCESS_CODE?: string;
  /** Strict, for guesses at the access code. */
  CODE_ATTEMPTS: DurableObjectNamespace<AttemptCounter>;
  /** Approximate, for floods. Each route is counted separately. */
  AUTH_LIMIT: RateLimit;
}

/** What is encrypted into a grant: the caller's identity, and the access code it was made under. */
interface GrantProps extends AuthProps {
  readonly grantMark: string;
}

const LIMITED_ROUTES = [ACCESS_PATH, "/authorize", "/signin", "/oauth/token", "/oauth/register"];

const { ISSUER, MCP_SERVER_URL } = env as unknown as AuthEnv;
const APPROVALS = approvalUrls(MCP_SERVER_URL);
const APPROVAL_PAGE_NAME = "Gatekeeper approval page";
const APPROVAL_CLIENT_KEY = "gatekeeper:approval-page-client-id";

const SCOPE_LABELS: Readonly<Record<string, string>> = {
  "mcp:read": "Read exceptions and the audit log",
  "mcp:write": "Propose actions on exceptions",
  "mcp:approve": "Submit approval decisions that you have confirmed yourself",
  offline_access: "Stay connected for up to a day without signing in again",
  [CONFIRM_SCOPE]: "Confirm approvals on the approval page",
};

const authorizationServer = new OAuthAuthorizationServer<AuthEnv>({
  issuer: ISSUER,
  resources: [MCP_SERVER_URL, APPROVALS.resource],
  // For older clients that don't name a resource.
  defaultResource: MCP_SERVER_URL,
  scopesSupported: [...SCOPES, CONFIRM_SCOPE],
  clientIdMetadataDocumentEnabled: true,
  // Deprecated by the 2026 MCP specification, kept for clients that don't support CIMD yet.
  clientRegistrationEndpoint: "/oauth/register",
  accessTokenTTL: 15 * 60,
  refreshTokenTTL: 24 * 60 * 60,
  tokenExchangeCallback: ({ resource, scope }) => {
    if (resource === APPROVALS.resource) return { accessTokenTTL: 10 * 60, refreshTokenTTL: 0 };
    // A refresh token only if the user agreed to stay connected.
    return scope.includes("offline_access") ? undefined : { refreshTokenTTL: 0 };
  },
  // The code is a fixed OAuth word. Descriptions can quote the request, so they aren't logged.
  onError: ({ code, status }) => console.warn(JSON.stringify({ event: "oauth_error", code, status })),
});

/** The most this user can give this client. Empty means the request must be refused. */
function grantableScopes(user: User, request: AuthRequest): string[] {
  const forApprovalPage = request.redirectUri === APPROVALS.callback;
  if (request.resource === APPROVALS.resource) {
    // Codes for the approval page may only ever be sent to the approval page itself.
    return forApprovalPage && user.role === "approver" ? [CONFIRM_SCOPE] : [];
  }
  return forApprovalPage ? [] : [...scopesForRole(user.role), "offline_access"];
}

function consentPage(
  user: User,
  request: AuthRequest,
  details: ConsentDescription,
  consent: { handle: string; headers: Headers },
  query: string,
): Response {
  const asked = request.scope.length > 0 ? request.scope : ["mcp:read"];
  const scopes = grantableScopes(user, request)
    .map(
      (scope) =>
        `<label><input type="checkbox" name="scope" value="${escapeHtml(scope)}"` +
        `${asked.includes(scope) ? " checked" : ""}> <strong>${escapeHtml(scope)}</strong>: ` +
        `${escapeHtml(SCOPE_LABELS[scope] ?? "")}</label>`,
    )
    .join("");
  // Whatever client asked, the code can only go to our own page, so that is what is described.
  const isApprovalPage = request.redirectUri === APPROVALS.callback;
  const clientName = isApprovalPage ? APPROVAL_PAGE_NAME : details.clientName;
  const publisher = isApprovalPage
    ? "This is Gatekeeper's own page."
    : details.clientDomain
      ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
      : "This app registered itself, so its name is not verified.";
  const loopback = details.redirectIsLoopback && !isApprovalPage
    ? `<p class="note">This gives access to an app on your own computer. Continue only if you just started it.</p>`
    : "";
  return htmlPage(
    isApprovalPage ? "Sign in to review an approval" : `Allow ${clientName} to use Gatekeeper?`,
    `<p>${publisher}</p><dl>` +
      `<dt>App</dt><dd>${escapeHtml(clientName)}</dd>` +
      `<dt>Access is sent to</dt><dd>${escapeHtml(details.redirectHost)}</dd>` +
      `<dt>For</dt><dd>${escapeHtml(request.resource ?? MCP_SERVER_URL)}</dd>` +
      `<dt>Signed in as</dt><dd>${escapeHtml(user.name)} (${escapeHtml(user.role)})</dd></dl>${loopback}` +
      `<form method="post" action="/authorize">` +
      `<input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">` +
      `<input type="hidden" name="user" value="${escapeHtml(user.userId)}">${scopes}` +
      `<p><button name="decision" value="allow">Allow</button>` +
      `<button name="decision" value="deny">Deny</button></p></form>` +
      `<p><a href="/signin${escapeHtml(query)}">Sign in as someone else</a></p>`,
    { headers: consent.headers },
  );
}

async function showConsent(request: Request, oauth: OAuthHelpers, idp: DemoIdp): Promise<Response> {
  // Checks the client, the exact redirect URI, the resource and PKCE before anyone signs in.
  const authRequest = await oauth.parseAuthRequest(request);
  const { search } = new URL(request.url);
  const user = await idp.currentUser(request);
  if (!user) return redirect(`${ISSUER}/signin${search}`);

  if (grantableScopes(user, authRequest).length === 0) {
    return htmlPage(
      "This account can't be used here",
      `<p>${escapeHtml(user.name)} has the ${escapeHtml(user.role)} role, which this app can't use.</p>` +
        `<p><a href="/signin${escapeHtml(search)}">Sign in as someone else</a></p>`,
      { status: 403, formAction: "'none'" },
    );
  }
  const details = await oauth.describeConsent(authRequest);
  return consentPage(user, authRequest, details, await oauth.beginConsent(authRequest), search);
}

async function submitConsent(
  request: Request,
  oauth: OAuthHelpers,
  idp: DemoIdp,
  gate: AccessGate,
): Promise<Response> {
  if (!isSameOriginPost(request, ISSUER)) {
    return messagePage("Request refused", "This form was not sent from the consent page.", 403);
  }
  const form = await request.formData();
  const handle = String(form.get("handle"));
  if (form.get("decision") !== "allow") {
    const denied = await oauth.denyConsent(request, handle);
    return redirect(denied.redirectTo, denied.headers);
  }

  const user = await idp.currentUser(request);
  if (!user || form.get("user") !== user.userId) {
    return messagePage("Please start again", "You signed out or changed user after this page opened.", 400);
  }
  const scope = form.getAll("scope").map(String);
  if (scope.length === 0) {
    return messagePage("Nothing was allowed", "Go back and tick at least one permission.", 400);
  }
  const approved = await oauth.approveConsent(request, handle, { scope });
  // The form is only the browser's word, so check it again against the user's role.
  const grantable = grantableScopes(user, approved.request);
  if (!scope.every((item) => grantable.includes(item))) {
    return messagePage("Not allowed", "Your role can't give one of those permissions.", 403);
  }

  const { userId, tenantId, role } = user;
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId,
    metadata: {},
    scope,
    props: { userId, tenantId, role, grantMark: await gate.grantMark() } satisfies GrantProps,
  });
  return redirect(redirectTo, approved.headers);
}

async function authorize(
  request: Request,
  workerEnv: AuthEnv,
  idp: DemoIdp,
  gate: AccessGate,
): Promise<Response> {
  const oauth = authorizationServer.getOAuthApi(workerEnv);
  try {
    if (request.method === "GET") return await showConsent(request, oauth, idp);
    if (request.method === "POST") return await submitConsent(request, oauth, idp, gate);
    return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  } catch (error) {
    // redirectTo is only set once the client and its redirect URI have been verified.
    if (error instanceof AuthorizationError && error.redirectTo) return redirect(error.redirectTo);
    if (error instanceof AuthorizationError) {
      return messagePage("This request can't be completed", error.description, 400);
    }
    if (error instanceof CimdFetchError) {
      return messagePage("This app could not be verified", "Its details could not be loaded.", 400);
    }
    throw error;
  }
}

export { AttemptCounter } from "./attempt-counter";

export default class AuthServer extends WorkerEntrypoint<AuthEnv> implements AuthServerBinding {
  readonly #gate = new AccessGate(this.env.DEMO_ACCESS_CODE);

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const route = LIMITED_ROUTES.find((known) => known === pathname) ?? "other";
    const tooMany = await refuseIfTooMany(this.env.AUTH_LIMIT, request, route);
    if (tooMany) return tooMany;
    if (pathname === ACCESS_PATH && request.method === "POST") {
      const wait = await this.env.CODE_ATTEMPTS.getByName(clientKey(request)).attempt();
      if (wait > 0) return tooManyRequests(route, wait);
    }

    const idp = new DemoIdp(this.env.OAUTH_KV, ISSUER, this.#gate);
    if (pathname === "/authorize") return authorize(request, this.env, idp, this.#gate);
    if (pathname === "/signin" || pathname === ACCESS_PATH) return idp.handleSignIn(request);
    return authorizationServer.fetch(request, this.env, this.ctx);
  }

  /** Refuses tokens issued under an earlier access code, or while no code is set. */
  async validateToken(resource: string, token: string) {
    const valid = await authorizationServer.validateToken<GrantProps>(resource, token, this.env);
    if (!valid || !(await this.#gate.isGrantMark(valid.props.grantMark))) return null;
    const { userId, tenantId, role } = valid.props;
    return { ...valid, props: { userId, tenantId, role } satisfies AuthProps };
  }

  async approvalPageClientId(): Promise<string> {
    const known = await this.env.OAUTH_KV.get(APPROVAL_CLIENT_KEY);
    if (known) return known;
    // Two first visits at once could create two clients. Both would work, so that is harmless.
    const { clientId } = await authorizationServer.getOAuthApi(this.env).createClient({
      clientName: APPROVAL_PAGE_NAME,
      redirectUris: [APPROVALS.callback],
      grantTypes: ["authorization_code"],
      tokenEndpointAuthMethod: "none",
    });
    await this.env.OAUTH_KV.put(APPROVAL_CLIENT_KEY, clientId);
    return clientId;
  }
}
