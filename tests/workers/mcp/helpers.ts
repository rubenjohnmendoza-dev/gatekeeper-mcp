import { env, exports } from "cloudflare:workers";
import type { AuditEvent } from "../../../src/domain/types";
import { D1Store } from "../../../src/store/d1-store";
import type { McpEnv } from "../../../src/workers/mcp/index";
import { Browser, hiddenField, ISSUER, locationOf, MCP_ORIGIN, MCP_URL, openConsent, allow, withAddress } from "../browser";

export const bindings = env as unknown as McpEnv;
export const TENANT = "northwind-freight";
const worker = (exports as unknown as { default: Fetcher }).default;

/** Sends each request to the Worker that owns its address, as the internet would. */
export function send(original: Request): Promise<Response> {
  const request = withAddress(original);
  const { origin } = new URL(request.url);
  if (origin === ISSUER) return bindings.AUTH_SERVER.fetch(request);
  if (origin === MCP_ORIGIN) return worker.fetch(request);
  throw new Error(`Unexpected request to ${origin}`);
}

export function store(): D1Store {
  return new D1Store(bindings.DB, bindings.AUDIT_ANCHORS);
}

export async function events(tenantId = TENANT): Promise<AuditEvent[]> {
  return (await store().readAuditChain(tenantId)).events;
}

/** Adds an invented open exception, so that tests don't depend on each other's records. */
export async function openException(tenantId = TENANT): Promise<string> {
  const id = `exc-${crypto.randomUUID()}`;
  await bindings.DB.prepare(
    `INSERT INTO exceptions (tenant_id, id, shipment_ref, description, status, created_at)
     VALUES (?1, ?2, 'SHP-0001', 'Invented test exception.', 'open', '2027-01-03T15:30:00.000Z')`,
  )
    .bind(tenantId, id)
    .run();
  return id;
}

export function rpc(token: string | null, method: string, params: object = {}): Promise<Response> {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  return send(new Request(MCP_URL, { method: "POST", headers, body }));
}

/** Reads the one JSON-RPC message in a plain or event-stream response. */
export async function messageOf(response: Response): Promise<{ result?: any; error?: any }> {
  const text = await response.text();
  const data = /^data: (.*)$/m.exec(text)?.[1] ?? text;
  return JSON.parse(data) as { result?: any; error?: any };
}

export interface ToolReply {
  readonly status: number;
  readonly isError: boolean;
  readonly value: any;
  readonly headers: Headers;
}

export async function callTool(token: string, name: string, args: object = {}): Promise<ToolReply> {
  const response = await rpc(token, "tools/call", { name, arguments: args });
  const { status, headers } = response;
  if (status !== 200) return { status, isError: true, value: await response.text(), headers };
  const { result } = await messageOf(response);
  return { status, isError: result.isError === true, value: JSON.parse(result.content[0].text), headers };
}

export function codeOf(reply: ToolReply): string | null {
  return reply.isError ? reply.value.error.code : null;
}

/** Signs a browser in to the approval page and returns that page. */
export async function openApproval(
  browser: Browser,
  approvalId: string,
  userId = "demo-approver",
): Promise<Response> {
  const url = `${MCP_ORIGIN}/approvals/${approvalId}`;
  const first = await browser.get(url);
  if (first.status !== 303) return first;
  const consent = await openConsent(browser, locationOf(first), userId);
  if (consent.status !== 200) return consent;
  const callback = await browser.get(locationOf(await allow(browser, consent, ["approval:confirm"])));
  return browser.get(locationOf(callback));
}

export function tokenOnPage(html: string): string {
  const token = /<code id="confirmation-token">([^<]+)<\/code>/.exec(html)?.[1];
  if (!token) throw new Error("The page shows no confirmation token");
  return token;
}

/** What a person does: open the page, sign in, and press a button. */
export async function confirmAsPerson(
  approvalId: string,
  decision: "approve" | "reject" = "approve",
  browser = new Browser(send),
): Promise<string> {
  const html = await (await openApproval(browser, approvalId)).text();
  const response = await browser.post(`${MCP_ORIGIN}/approvals/${approvalId}`, [
    ["csrf", hiddenField(html, "csrf")],
    ["decision", decision],
  ]);
  if (response.status !== 200) throw new Error(`The page answered ${response.status}`);
  return tokenOnPage(await response.text());
}
