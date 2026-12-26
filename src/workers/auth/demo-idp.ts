import { sha256Hex } from "../../domain/audit";
import type { AuthProps } from "../shared/contract";
import { escapeHtml, htmlPage, messagePage } from "../shared/html";
import { hostCookie, isSameOriginPost, randomToken, readCookie, redirect } from "../shared/http";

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
  /** Serves /signin. The query string is the authorization request to go back to. */
  handleSignIn(request: Request): Promise<Response>;
}

/** Three invented people at an invented company. IDs are opaque because they are audited. */
export const DEMO_USERS: readonly User[] = [
  { userId: "demo-viewer", name: "Mara Quill", role: "viewer", tenantId: "northwind-freight" },
  { userId: "demo-operator", name: "Theo Brandt", role: "operator", tenantId: "northwind-freight" },
  { userId: "demo-approver", name: "Ines Varga", role: "approver", tenantId: "northwind-freight" },
];

const COOKIE = "__Host-gatekeeper-session";
const SESSION_SECONDS = 60 * 60;

interface Session {
  readonly userId: string;
  readonly expiresAt: number;
}

/**
 * Sign-in for the demo. Anyone who can open the page can pick any user, because it asks for no
 * password. It shows the flow. It does not prove who someone is.
 */
export class DemoIdp implements IdentityProvider {
  readonly #kv: KVNamespace;
  readonly #origin: string;

  constructor(kv: KVNamespace, issuer: string) {
    this.#kv = kv;
    this.#origin = new URL(issuer).origin;
  }

  async currentUser(request: Request): Promise<User | null> {
    const id = readCookie(request, COOKIE);
    if (!id) return null;
    const session = await this.#kv.get<Session>(await sessionKey(id), "json");
    if (!session || session.expiresAt <= Date.now()) return null;
    return DEMO_USERS.find((user) => user.userId === session.userId) ?? null;
  }

  async handleSignIn(request: Request): Promise<Response> {
    // Only ever sent back to our own /authorize, so this can't be used as an open redirect.
    const query = new URL(request.url).search;
    if (request.method === "GET") return signInPage(query);
    if (!isSameOriginPost(request, this.#origin)) {
      return messagePage("Sign-in refused", "This form was not sent from the sign-in page.", 403);
    }
    const chosen = (await request.formData()).get("user");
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
}

async function sessionKey(id: string): Promise<string> {
  return `demo-session:${await sha256Hex(id)}`;
}

function signInPage(query: string): Response {
  const buttons = DEMO_USERS.map(
    (user) =>
      `<button name="user" value="${escapeHtml(user.userId)}">` +
      `${escapeHtml(user.name)} (${escapeHtml(user.role)})</button>`,
  ).join("");
  return htmlPage(
    "Sign in to Gatekeeper (demo)",
    `<p class="note">Demo sign-in. These people are invented and there is no password.</p>` +
      `<form method="post" action="/signin${escapeHtml(query)}">${buttons}</form>`,
    { formAction: "'self'" },
  );
}
