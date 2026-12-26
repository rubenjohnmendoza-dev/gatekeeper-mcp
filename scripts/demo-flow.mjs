/**
 * Runs the whole demo against running Workers, locally or deployed, and checks each step:
 * operator signs in and proposes, approver signs in, a decision without confirmation is refused,
 * the approver confirms on the web page, the decision succeeds, and the audit chain verifies.
 *
 *   npm run demo -- http://localhost:8787/mcp
 *   npm run demo -- http://localhost:8787/mcp --propose-only   stops with a proposal to approve by hand
 *   npm run demo -- https://<MCP server>/mcp --signed-out        only the checks that need no access code
 *
 * The official MCP client library does discovery, registration, PKCE and tool calls. This script
 * plays the person at the browser by submitting the same forms. It only uses the demo users, and
 * it never prints a token or the access code. The code comes from .dev.vars for localhost, and
 * from the file that "npm run access-code:production" saved for the deployed demo.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { patientFetch } from "./patient-fetch.mjs";

const mcpUrl = new URL(process.argv[2] ?? "http://localhost:8787/mcp");
const CALLBACK = "http://localhost:9/callback"; // Nothing listens here. The script reads the redirect.

function readAccessCode() {
  if (["localhost", "127.0.0.1"].includes(mcpUrl.hostname)) {
    return /^DEMO_ACCESS_CODE="(.+)"$/m.exec(readFileSync(".dev.vars", "utf8"))[1];
  }
  return readFileSync(path.join(homedir(), ".gatekeeper", "demo-access-code.txt"), "utf8").trim();
}

function step(message) {
  console.log(`ok  ${message}`);
}

/** Keeps cookies per site and follows redirects until one leaves for the app's callback. */
class Browser {
  #cookies = new Map();

  async open(url, form) {
    let next = { url: new URL(url), form };
    for (let hops = 0; hops < 10; hops += 1) {
      const { origin } = next.url;
      const jar = this.#cookies.get(origin) ?? new Map();
      this.#cookies.set(origin, jar);
      const response = await patientFetch(next.url, {
        method: next.form ? "POST" : "GET",
        body: next.form ? new URLSearchParams(next.form) : undefined,
        headers: {
          Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
          ...(next.form ? { Origin: origin } : {}),
        },
        redirect: "manual",
      });
      for (const line of response.headers.getSetCookie()) {
        const [pair] = line.split(";");
        const name = pair.slice(0, pair.indexOf("="));
        jar.set(name, pair.slice(name.length + 1));
      }
      const location = response.headers.get("Location");
      if (!location) return { url: next.url, status: response.status, html: await response.text() };
      const target = new URL(location, next.url);
      if (target.href.startsWith(CALLBACK)) return { url: target, status: response.status, html: "" };
      next = { url: target };
    }
    throw new Error("Too many redirects");
  }
}

const field = (html, name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1];

/** Enters the access code, signs in as a demo user and allows the given scopes. */
async function signInAndAllow(browser, url, userId, scopes) {
  let page = await browser.open(url);
  if (page.html.includes('name="code"')) {
    page = await browser.open(new URL(`/signin/access${page.url.search}`, page.url), [
      ["code", accessCode],
    ]);
    assert.equal(page.status, 200, "the access code was refused");
  }
  if (page.url.pathname === "/signin") page = await browser.open(page.url, [["user", userId]]);
  assert.equal(page.status, 200, "consent page");
  return browser.open(new URL("/authorize", page.url), [
    ["handle", field(page.html, "handle")],
    ["user", field(page.html, "user")],
    ...scopes.map((scope) => ["scope", scope]),
    ["decision", "allow"],
  ]);
}

/** Connects a real MCP client on behalf of a demo user. */
async function connectAs(userId, scopes) {
  const saved = {};
  let redirectTo;
  const authProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: {
      client_name: "Gatekeeper demo script",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    },
    clientInformation: () => saved.client,
    saveClientInformation: (client) => void (saved.client = client),
    tokens: () => saved.tokens,
    saveTokens: (tokens) => void (saved.tokens = tokens),
    saveCodeVerifier: (verifier) => void (saved.verifier = verifier),
    codeVerifier: () => saved.verifier,
    redirectToAuthorization: (url) => void (redirectTo = url),
    saveDiscoveryState: (state) => void (saved.discovery = state),
    discoveryState: () => saved.discovery,
  };
  const newTransport = () => new StreamableHTTPClientTransport(mcpUrl, { authProvider, fetch: patientFetch });

  const first = newTransport();
  await assert.rejects(new Client({ name: "demo", version: "1.0.0" }).connect(first), UnauthorizedError);
  const callback = await signInAndAllow(new Browser(), redirectTo, userId, scopes);
  await first.finishAuth(callback.url.searchParams);

  const client = new Client({ name: "demo", version: "1.0.0" });
  await client.connect(newTransport());
  return async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse(result.content[0].text);
  };
}

const signedOut = await patientFetch(mcpUrl, { method: "POST" });
assert.equal(signedOut.status, 401);
const metadataUrl = /resource_metadata="([^"]+)"/.exec(signedOut.headers.get("WWW-Authenticate"))[1];
const metadata = await (await patientFetch(metadataUrl)).json();
assert.equal(metadata.resource, mcpUrl.href);
step(`signed-out request gets 401, and its metadata names ${metadata.authorization_servers[0]}`);

const authOrigin = metadata.authorization_servers[0];
const locked = await new Browser().open(`${authOrigin}/signin`);
assert.match(locked.html, /name="code"/);
assert.doesNotMatch(locked.html, /demo-approver/);
const wrong = await new Browser().open(`${authOrigin}/signin/access`, [["code", "not-the-access-code"]]);
assert.equal(wrong.status, 403);
assert.doesNotMatch(wrong.html, /demo-approver/);
step("demo users are hidden until the access code is right, and a wrong code is refused");

if (process.argv.includes("--signed-out")) process.exit(0);

const accessCode = readAccessCode();
const operator = await connectAs("demo-operator", ["mcp:read", "mcp:write"]);
const [exception] = await operator("list_exceptions", { status: "open" });
assert.ok(exception, "There is no open demo exception left. Run: npm run demo:reset");
const proposal = await operator("propose_action", {
  exceptionId: exception.id,
  resolution: "reship",
  reason: "Replacement stock is available",
});
const approvalId = proposal.approval.id;
step(`operator proposed "reship" for ${exception.id}`);

if (process.argv.includes("--propose-only")) {
  console.log(`\nWaiting for approval: ${proposal.approvalPage}`);
  process.exit(0);
}

const approver = await connectAs("demo-approver", ["mcp:read", "mcp:approve"]);
const decision = { approvalId, decision: "approve", reason: "Stock and address checked" };
const early = await approver("decide_approval", decision);
assert.equal(early.error.code, "confirmation_required");
step("approver's MCP client alone is refused: confirmation_required");

const person = new Browser();
const page = await signInAndAllow(person, proposal.approvalPage, "demo-approver", ["approval:confirm"]);
assert.match(page.html, /Review this approval/);
const confirmed = await person.open(page.url, [
  ["csrf", field(page.html, "csrf")],
  ["decision", "approve"],
]);
const confirmationToken = /id="confirmation-token">([^<]+)</.exec(confirmed.html)[1];
step("approver pressed Approve on the web page and received a one-time token");

const decided = await approver("decide_approval", { ...decision, confirmationToken });
assert.equal(decided.exception.status, "resolved");
step(`decide_approval succeeded, and ${exception.id} is resolved`);

const again = await approver("decide_approval", { ...decision, confirmationToken });
assert.equal(again.error.code, "confirmation_used");
step("using the same token again is refused: confirmation_used");

const chain = await approver("verify_audit_chain", { tenantId: exception.tenantId });
assert.deepEqual(chain, { valid: true, firstBadSeq: null });
const log = await approver("get_audit_log", { limit: 200 });
const actions = log.filter((event) => event.target_id === approvalId).map((event) => event.action);
assert.deepEqual(actions, [
  "action_proposed",
  "tool_denied",
  "confirmation_issued",
  "action_approved",
  "tool_denied",
]);
step(`audit chain verifies, with ${actions.length} events for this approval`);
