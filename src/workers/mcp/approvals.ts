import { createApprovalGate, type IssuedConfirmation } from "../../domain/gate";
import {
  CONFIRM_SCOPE,
  DECISIONS,
  type Approval,
  type Decision,
  type ErrorCode,
  type Exception,
  type Identity,
} from "../../domain/types";
import { D1Store } from "../../store/d1-store";
import { approvalUrls } from "../shared/contract";
import { escapeHtml, htmlPage, messagePage } from "../shared/html";
import {
  base64Url,
  hostCookie,
  isSameOriginPost,
  randomToken,
  readCookie,
  redirect,
} from "../shared/http";
import type { McpEnv } from "./index";

/** The approval page's own access token. HttpOnly, and never the MCP client's token. */
const SESSION_COOKIE = "__Host-gatekeeper-approver";
/** The OAuth state, PKCE verifier and approval to come back to, for one sign-in. */
const LOGIN_COOKIE = "__Host-gatekeeper-login";
const LOGIN_SECONDS = 10 * 60;
const APPROVAL_PATH = /^\/approvals\/([A-Za-z0-9-]{1,100})$/;

interface Session {
  readonly token: string;
  readonly identity: Identity;
}

const STATUS_BY_CODE: Partial<Record<ErrorCode, number>> = {
  approval_not_found: 404,
  exception_not_found: 404,
  approval_already_decided: 409,
  approval_exception_mismatch: 409,
  write_conflict: 503,
  invalid_input: 400,
};

export async function handleApprovals(request: Request, env: McpEnv): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/approvals/callback") return finishSignIn(request, env);

  const approvalId = APPROVAL_PATH.exec(url.pathname)?.[1];
  if (!approvalId) return messagePage("Not found", "There is no page here.", 404);
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  }

  const session = await readSession(request, env);
  if (!session) {
    return request.method === "GET"
      ? startSignIn(approvalId, env)
      : messagePage("Please start again", "Your sign-in has expired. Nothing was confirmed.", 401);
  }
  const gate = createApprovalGate(session.identity, new D1Store(env.DB, env.AUDIT_ANCHORS));

  if (request.method === "GET") {
    const result = await gate.view({ approvalId });
    return result.ok
      ? approvalPage(result.data, session, await csrfToken(session, approvalId))
      : problemPage(result.error);
  }

  const { origin } = new URL(env.MCP_SERVER_URL);
  const form = isSameOriginPost(request, origin) ? await request.formData() : null;
  if (!form || !(await isCsrfToken(session, approvalId, form.get("csrf")))) {
    return messagePage("Request refused", "This was not sent from the approval page.", 403);
  }
  const decision = DECISIONS.find((known) => known === form.get("decision"));
  if (!decision) return messagePage("Request refused", "Choose Approve or Reject.", 400);

  const result = await gate.confirm({ approvalId, decision });
  return result.ok ? confirmedPage(result.data) : problemPage(result.error);
}

async function readSession(request: Request, env: McpEnv): Promise<Session | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const { resource } = approvalUrls(env.MCP_SERVER_URL);
  // Asks for the approval page's own resource, so a token issued for /mcp is refused here.
  const valid = await env.AUTH_SERVER.validateToken(resource, token);
  if (!valid || valid.audience !== resource) return null;
  const { userId, tenantId, role } = valid.props;
  return { token, identity: { userId, tenantId, role, scopes: valid.scope } };
}

async function startSignIn(approvalId: string, env: McpEnv): Promise<Response> {
  const { resource, callback } = approvalUrls(env.MCP_SERVER_URL);
  const state = randomToken();
  const verifier = randomToken();
  const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: await env.AUTH_SERVER.approvalPageClientId(),
    redirect_uri: callback,
    resource,
    scope: CONFIRM_SCOPE,
    state,
    code_challenge: base64Url(new Uint8Array(challenge)),
    code_challenge_method: "S256",
  });
  const cookie = hostCookie(LOGIN_COOKIE, `${state}.${verifier}.${approvalId}`, LOGIN_SECONDS);
  return redirect(`${env.ISSUER}/authorize?${query}`, new Headers({ "Set-Cookie": cookie }));
}

async function finishSignIn(request: Request, env: McpEnv): Promise<Response> {
  const headers = new Headers({ "Set-Cookie": hostCookie(LOGIN_COOKIE, "", 0) });
  const failed = () =>
    messagePage("Sign-in failed", "Open the approval link again to start over.", 400, headers);

  const params = new URL(request.url).searchParams;
  const [state, verifier, approvalId] = (readCookie(request, LOGIN_COOKIE) ?? "").split(".");
  const code = params.get("code");
  if (!state || !verifier || !approvalId || params.get("state") !== state) return failed();
  if (!code || params.get("iss") !== env.ISSUER) return failed();

  const { resource, callback } = approvalUrls(env.MCP_SERVER_URL);
  // Over the Service Binding, so the code and the token never leave Cloudflare's network.
  const response = await env.AUTH_SERVER.fetch(`${env.ISSUER}/oauth/token`, {
    method: "POST",
    // Passed on so that the authorization server limits the visitor, not this Worker.
    headers: { "CF-Connecting-IP": request.headers.get("CF-Connecting-IP") ?? "unknown" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: await env.AUTH_SERVER.approvalPageClientId(),
      redirect_uri: callback,
      code_verifier: verifier,
      resource,
    }),
  });
  if (!response.ok) return failed();
  const token = await response.json<{ access_token: string; expires_in: number }>();
  headers.append("Set-Cookie", hostCookie(SESSION_COOKIE, token.access_token, token.expires_in));
  return redirect(`${resource}/${approvalId}`, headers);
}

/** Keyed with the session's own token, so it needs no extra secret and ends with the session. */
function csrfKey(session: Session): Promise<CryptoKey> {
  const secret = new TextEncoder().encode(session.token);
  return crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

function csrfMessage(approvalId: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`gatekeeper-csrf:${approvalId}`);
}

async function csrfToken(session: Session, approvalId: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await csrfKey(session), csrfMessage(approvalId));
  return Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function isCsrfToken(session: Session, approvalId: string, given: unknown): Promise<boolean> {
  if (typeof given !== "string" || !/^[0-9a-f]{64}$/.test(given)) return false;
  const mac = Uint8Array.from(given.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  // verify() compares in constant time.
  return crypto.subtle.verify("HMAC", await csrfKey(session), mac, csrfMessage(approvalId));
}

function approvalPage(
  { approval, exception }: { approval: Approval; exception: Exception },
  session: Session,
  csrf: string,
): Response {
  const rows: [string, string][] = [
    ["Shipment", exception.shipmentRef],
    ["Problem", exception.description],
    ["Proposed action", approval.resolution],
    ["Reason given", approval.proposalReason],
    ["Proposed by", approval.proposedBy],
    ["Proposed at", approval.proposedAt],
    ["Status", approval.status],
    ["You are", session.identity.userId],
  ];
  const list = rows
    .map(([name, value]) => `<dt>${escapeHtml(name)}</dt><dd>${escapeHtml(value)}</dd>`)
    .join("");
  const form =
    approval.status === "pending" && approval.proposedBy !== session.identity.userId
      ? `<form method="post"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">` +
        `<button name="decision" value="approve">Approve</button>` +
        `<button name="decision" value="reject">Reject</button></form>`
      : `<p class="note">You can't decide this approval.</p>`;
  return htmlPage(
    "Review this approval",
    `<p>The problem and the reason were written by other people. Check them before you decide.</p>` +
      `<dl>${list}</dl>${form}`,
    { formAction: "'self'" },
  );
}

function confirmedPage({ token, decision, expiresAt }: IssuedConfirmation): Response {
  const chosen: Record<Decision, string> = { approve: "Approve", reject: "Reject" };
  return htmlPage(
    `You chose: ${chosen[decision]}`,
    `<p>Nothing has changed yet. Give this token to your assistant to finish. It works once, only ` +
      `for you, only for this decision, until ${escapeHtml(expiresAt)}.</p>` +
      `<code id="confirmation-token">${escapeHtml(token)}</code>` +
      `<p>Changed your mind? Go back and choose again. That cancels this token.</p>`,
    { formAction: "'none'" },
  );
}

function problemPage(error: { code: ErrorCode; message: string }): Response {
  return messagePage("This can't be done", error.message, STATUS_BY_CODE[error.code] ?? 403);
}
