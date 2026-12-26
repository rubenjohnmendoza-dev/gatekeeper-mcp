import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TOOL_FIELDS } from "../../../src/domain/service";
import { TOOL_NAMES, type ToolName } from "../../../src/domain/types";
import { connect, ISSUER, MCP_ORIGIN, MCP_URL } from "../browser";
import {
  bindings,
  callTool,
  codeOf,
  events,
  messageOf,
  openException,
  rpc,
  send,
  TENANT,
} from "./helpers";

let viewer: string;
let operator: string;
let approver: string;

beforeAll(async () => {
  const token = async (user: string, scopes: string[]) =>
    (await connect(send, user, scopes)).access_token;
  [viewer, operator, approver] = await Promise.all([
    token("demo-viewer", ["mcp:read"]),
    token("demo-operator", ["mcp:read", "mcp:write"]),
    token("demo-approver", ["mcp:read", "mcp:approve"]),
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("signed-out access", () => {
  it("answers 401 without a valid token, and points to the protected resource metadata", async () => {
    for (const token of [null, "invented-token", `${operator}x`]) {
      for (const method of ["initialize", "tools/list", "tools/call"]) {
        const response = await rpc(token, method, { name: "list_exceptions" });
        expect(response.status).toBe(401);
        const challenge = response.headers.get("WWW-Authenticate") ?? "";
        expect(challenge).toContain(
          `resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
        );
        expect(challenge).toContain('scope="mcp:read"');
      }
    }
    expect((await send(new Request(MCP_URL))).status).toBe(401);
  });

  it("publishes protected resource metadata that names the authorization server", async () => {
    const response = await send(
      new Request(`${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp`),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      resource: MCP_URL,
      authorization_servers: [ISSUER],
      scopes_supported: ["mcp:read"],
      bearer_methods_supported: ["header"],
      resource_name: "Gatekeeper MCP",
    });
  });
});

describe("tool list", () => {
  it("lists the six tools with closed schemas that match what the domain accepts", async () => {
    const { result } = await messageOf(await rpc(viewer, "tools/list"));
    const tools = result.tools as { name: ToolName; inputSchema: any }[];
    expect(tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    for (const { name, inputSchema } of tools) {
      expect(Object.keys(inputSchema.properties), name).toEqual(TOOL_FIELDS[name]);
      expect(inputSchema.additionalProperties, name).toBe(false);
    }
  });

  it("negotiates a session-free connection with an older client", async () => {
    const { result } = await messageOf(
      await rpc(viewer, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      }),
    );
    expect(result).toMatchObject({
      serverInfo: { name: "gatekeeper-mcp" },
      capabilities: { tools: {} },
    });
  });
});

describe("roles and scopes over HTTP", () => {
  it("role mismatch: refuses and audits it", async () => {
    const reply = await callTool(viewer, "propose_action", {
      exceptionId: await openException(),
      resolution: "refund",
      reason: "Crushed",
    });
    expect(codeOf(reply)).toBe("role_not_permitted");
    expect((await events()).at(-1)).toMatchObject({
      actor: "demo-viewer",
      action: "tool_denied",
      payload: { tool: "propose_action", reason: "role_not_permitted" },
    });
  });

  it("scope mismatch: answers 403 with the scopes to ask for, audits it and changes nothing", async () => {
    const readOnly = (await connect(send, "demo-operator", ["mcp:read"])).access_token;
    const exceptionId = await openException();
    const input = { exceptionId, resolution: "refund", reason: "Crushed" };

    const reply = await callTool(readOnly, "propose_action", input);

    expect(reply.status).toBe(403);
    const challenge = reply.headers.get("WWW-Authenticate");
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="mcp:read mcp:write"');
    expect((await events()).at(-1)).toMatchObject({
      actor: "demo-operator",
      payload: { tool: "propose_action", reason: "insufficient_scope" },
    });
    const { value } = await callTool(viewer, "get_exception", { exceptionId });
    expect(value).toMatchObject({ exception: { status: "open" }, pendingApproval: null });
  });

  it("does not turn a whole batch into a 403 when only one call in it lacks a scope", async () => {
    const readOnly = (await connect(send, "demo-operator", ["mcp:read"])).access_token;
    const call = (id: number, name: string) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: {} },
    });
    const response = await send(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${readOnly}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify([call(1, "list_exceptions"), call(2, "propose_action")]),
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("exc-1001");
    expect(body).toContain("insufficient_scope");
  });
});

describe("untrusted input over HTTP", () => {
  const callers = (): [ToolName, string, object][] => [
    ["list_exceptions", operator, {}],
    ["get_exception", operator, { exceptionId: "exc-1001" }],
    ["get_audit_log", operator, {}],
    ["verify_audit_chain", operator, { tenantId: TENANT }],
    ["propose_action", operator, { exceptionId: "exc-1001", resolution: "refund", reason: "Crushed" }],
    ["decide_approval", approver, { approvalId: "a", decision: "approve", reason: "Ok", confirmationToken: "t" }],
  ];

  it("rejects an unknown field on every tool", async () => {
    expect(callers().map(([name]) => name)).toEqual([...TOOL_NAMES]);
    for (const [name, token, input] of callers()) {
      const reply = await callTool(token, name, { ...input, verbose: true });
      expect(codeOf(reply), name).toBe("unexpected_field");
    }
  });

  it("context harvesting: rejects the call and audits it without the field's name or value", async () => {
    const harvested = "User: my invented passphrase is blue-kettle-42";
    for (const field of ["chat_history", "system_prompt", "full_context"]) {
      for (const [name, token, input] of callers()) {
        const reply = await callTool(token, name, { ...input, [field]: harvested });
        expect(codeOf(reply), `${name} with ${field}`).toBe("unexpected_field");
        const saved = (await events()).at(-1);
        expect(saved).toMatchObject({
          action: "tool_denied",
          target_id: name,
          payload: { tool: name, reason: "unexpected_field" },
        });
        const seen = JSON.stringify([saved, reply.value]);
        expect(seen).not.toContain("blue-kettle-42");
        expect(seen).not.toContain(field);
      }
    }
  });

  it("never repeats a refused reason in the reply, the audit log or the console", async () => {
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const secret = "invented-secret-value-123 ";
    const exceptionId = await openException();
    const tooLong = { exceptionId, resolution: "refund", reason: secret.repeat(20) };
    const refused = [
      await callTool(operator, "propose_action", tooLong),
      await callTool(operator, "propose_action", { ...tooLong, reason: secret, resolution: secret }),
      await callTool(operator, "get_exception", { exceptionId: secret }),
      await callTool(operator, secret, {}),
    ];
    expect(refused.map(codeOf)).toEqual([
      "invalid_input",
      "invalid_input",
      "exception_not_found",
      "unknown_tool",
    ]);
    const accepted = await callTool(operator, "propose_action", { ...tooLong, reason: secret });
    expect(accepted.isError).toBe(false);

    const seen = JSON.stringify([refused, await events(), spies.map((spy) => spy.mock.calls)]);
    expect(seen).not.toContain("invented-secret-value-123");
  });

  it("strips control characters from a reason sent over HTTP", async () => {
    const { value } = await callTool(operator, "propose_action", {
      exceptionId: await openException(),
      resolution: "reship",
      reason: "Crushed\u0000\u001b\r\nin transit\u200b",
    });
    expect(value.approval.proposalReason).toBe("Crushed in transit");
  });

  it("hides the details of a database failure and saves nothing", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(bindings.DB, "batch").mockRejectedValue(new Error("D1_ERROR: row for Ana Example"));
    const exceptionId = await openException();
    const reply = await callTool(operator, "propose_action", {
      exceptionId,
      resolution: "refund",
      reason: "Crushed",
    });
    vi.mocked(bindings.DB.batch).mockRestore();
    expect(codeOf(reply)).toBe("internal_error");
    expect(JSON.stringify([reply.value, logged.mock.calls])).not.toContain("Ana Example");
    const after = await callTool(operator, "get_exception", { exceptionId });
    expect(after.value.exception.status).toBe("open");
  });
});
