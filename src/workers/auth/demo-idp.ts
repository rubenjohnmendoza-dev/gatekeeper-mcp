import { DEMO_TENANT } from "../../demo/reset";
import { sha256Hex } from "../../domain/audit";
import type { AuthProps } from "../shared/contract";
import { escapeHtml, htmlPage, messagePage } from "../shared/html";
import { hostCookie, isSameOriginPost, randomToken, readCookie, redirect } from "../shared/http";
import type { AccessGate } from "./access-gate";

export interface User extends AuthProps {
  readonly name: string;
}

/**
 * How the authorization server learns who is at the browser. To use a real provider, replace
 * the demo one with another implementation. See docs/identity-providers.md.
 */
export interface IdentityProvider {
  /** The signed-in user, or null. */
  currentUser(request: Request): Promise<User | null>;
  /** Serves /signin and below. The query string is the authorization request to go back to. */
  handleSignIn(request: Request): Promise<Response>;
}

/** Three invented people at an invented company. IDs are opaque because they are audited. */
export const DEMO_USERS: readonly User[] = [
  { userId: "demo-viewer", name: "Mara Quill", role: "viewer", tenantId: DEMO_TENANT },
  { userId: "demo-operator", name: "Theo Brandt", role: "operator", tenantId: DEMO_TENANT },
  { userId: "demo-approver", name: "Ines Varga", role: "approver", tenantId: DEMO_TENANT },
];

const COOKIE = "__Host-gatekeeper-session";
const PASS_COOKIE = "__Host-gatekeeper-demo-pass";
const SESSION_SECONDS = 60 * 60;
export const ACCESS_PATH = "/signin/access";

interface Session {
  readonly userId: string;
  readonly expiresAt: number;
}

/**
 * Sign-in for the demo. A shared access code comes first, then anyone who has it can pick any
 * user. It limits who can use the demo. It does not prove who someone is.
 */
export class DemoIdp implements IdentityProvider {
  readonly #kv: KVNamespace;
  readonly #origin: string;
  readonly #gate: AccessGate;

  constructor(kv: KVNamespace, issuer: string, gate: AccessGate) {
    this.#kv = kv;
    this.#gate = gate;
    this.#origin = new URL(issuer).origin;
  }

  async currentUser(request: Request): Promise<User | null> {
    const id = readCookie(request, COOKIE);
    if (!id || !(await this.#hasPass(request))) return null;
    const session = await this.#kv.get<Session>(await sessionKey(id), "json");
    if (!session || session.expiresAt <= Date.now()) return null;
    return DEMO_USERS.find((user) => user.userId === session.userId) ?? null;
  }

  async handleSignIn(request: Request): Promise<Response> {
    if (!this.#gate.isOpen) {
      return messagePage("The demo is closed", "Nobody can sign in at the moment.", 503);
    }
    // Only ever sent back to our own pages, so this can't be used as an open redirect.
    const { pathname, search: query } = new URL(request.url);
    const hasPass = await this.#hasPass(request);
    if (request.method === "GET") return hasPass ? signInPage(query) : accessCodePage(query);
    if (!isSameOriginPost(request, this.#origin)) {
      return messagePage("Sign-in refused", "This form was not sent from the sign-in page.", 403);
    }
    const form = await request.formData();
    if (pathname === ACCESS_PATH) return this.#enterCode(form.get("code"), query);
    if (!hasPass) return accessCodePage(query, "Enter the access code first.");

    const chosen = form.get("user");
    const user = DEMO_USERS.find((known) => known.userId === chosen);
    if (!user) return messagePage("Sign-in failed", "That is not one of the demo users.", 400);

    // A new ID at every sign-in. Only its hash is stored, so reading KV gives no usable session.
    const id = randomToken();
    const session: Session = { userId: user.userId, expiresAt: Date.now() + SESSION_SECONDS * 1000 };
    await this.#kv.put(await sessionKey(id), JSON.stringify(session), {
      expirationTtl: SESSION_SECONDS,
    });
    const headers = new Headers({ "Set-Cookie": hostCookie(COOKIE, id, SESSION_SECONDS) });
    return redirect(`${this.#origin}/authorize${query}`, headers);
  }

  #hasPass(request: Request): Promise<boolean> {
    return this.#gate.isPass(readCookie(request, PASS_COOKIE));
  }

  async #enterCode(code: unknown, query: string): Promise<Response> {
    if (!(await this.#gate.accepts(code))) {
      console.warn(JSON.stringify({ event: "access_code_refused" }));
      return accessCodePage(query, "That access code is not right.");
    }
    const pass = await this.#gate.issuePass(Date.now() + SESSION_SECONDS * 1000);
    const headers = new Headers({ "Set-Cookie": hostCookie(PASS_COOKIE, pass, SESSION_SECONDS) });
    return redirect(`${this.#origin}/signin${query}`, headers);
  }
}

async function sessionKey(id: string): Promise<string> {
  return `demo-session:${await sha256Hex(id)}`;
}

/** `problem` is fixed text, never what the visitor typed. */
function accessCodePage(query: string, problem?: string): Response {
  return htmlPage(
    "Gatekeeper demo access",
    (problem ? `<p class="note">${escapeHtml(problem)}</p>` : "") +
      `<p>This demo needs an access code. Ask the person who shared it with you.</p>` +
      `<form method="post" action="${ACCESS_PATH}${escapeHtml(query)}">` +
      `<label>Access code <input type="password" name="code" required autocomplete="off"></label>` +
      `<p><button>Continue</button></p></form>`,
    { formAction: "'self'", status: problem ? 403 : 200 },
  );
}

function signInPage(query: string): Response {
  const buttons = DEMO_USERS.map(
    (user) =>
      `<button name="user" value="${escapeHtml(user.userId)}">` +
      `${escapeHtml(user.name)} (${escapeHtml(user.role)})</button>`,
  ).join("");
  return htmlPage(
    "Sign in to Gatekeeper (demo)",
    `<p class="note">Demo sign-in. These people are invented and you can be any of them.</p>` +
      `<form method="post" action="/signin${escapeHtml(query)}">${buttons}</form>`,
    { formAction: "'self'" },
  );
}
