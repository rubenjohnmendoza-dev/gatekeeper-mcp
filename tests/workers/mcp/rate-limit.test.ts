import { afterEach, expect, it, vi } from "vitest";
import { connect, MCP_ORIGIN, MCP_URL } from "../browser";
import { send } from "./helpers";

const LIMIT = 120;

afterEach(() => {
  vi.restoreAllMocks();
});

function mcpRequest(ip: string, token?: string): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      "CF-Connecting-IP": ip,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

it("the MCP endpoint gets 429 after 120 requests in a minute, before the token is checked", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { access_token } = await connect(send, "demo-viewer", ["mcp:read"]);
  const ip = "192.0.2.30";
  const seen: number[] = [];
  // One more than two windows can hold, in case a new minute starts partway through.
  for (let i = 0; i < 2 * LIMIT + 1; i += 1) seen.push((await send(mcpRequest(ip))).status);

  expect(seen.slice(0, LIMIT)).toEqual(Array(LIMIT).fill(401));
  expect(seen).toContain(429);
  const refused = await send(mcpRequest(ip, access_token));
  expect(refused.status).toBe(429);
  expect(refused.headers.get("Retry-After")).toBe("60");

  // The same user at another address, and the approval page at this one, still work.
  expect((await send(mcpRequest("192.0.2.31", access_token))).status).toBe(200);
  const page = new Request(`${MCP_ORIGIN}/approvals/some-id`, {
    headers: { "CF-Connecting-IP": ip },
    redirect: "manual",
  });
  expect((await send(page)).status).toBe(303);
});

it("the approval page gets 429 after 120 requests in a minute", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const seen: number[] = [];
  for (let i = 0; i < 2 * LIMIT + 1; i += 1) {
    const request = new Request(`${MCP_ORIGIN}/approvals/some-id`, {
      method: "POST",
      headers: { "CF-Connecting-IP": "192.0.2.40" },
    });
    seen.push((await send(request)).status);
  }
  expect(seen.slice(0, LIMIT)).not.toContain(429);
  expect(seen).toContain(429);
});
