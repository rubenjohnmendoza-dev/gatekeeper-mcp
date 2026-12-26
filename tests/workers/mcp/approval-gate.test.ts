import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  allow,
  Browser,
  connect,
  hiddenField,
  ISSUER,
  locationOf,
  MCP_ORIGIN,
  openConsent,
} from "../browser";
import {
  bindings,
  callTool,
  codeOf,
  events,
  openApproval,
  openException,
  send,
  store,
  TENANT,
  tokenOnPage,
} from "./helpers";

const SESSION = "__Host-gatekeeper-approver";
let operator: string;
let approver: string;

beforeAll(async () => {
  operator = (await connect(send, "demo-operator", ["mcp:read", "mcp:write"])).access_token;
  approver = (await connect(send, "demo-approver", ["mcp:read", "mcp:approve"])).access_token;
});

afterEach(() => {
  vi.useRealTimers();
});

async function propose(): Promise<{ approvalId: string; exceptionId: string; url: string }> {
  const exceptionId = await openException();
  const { value } = await callTool(operator, "propose_action", {
    exceptionId,
    resolution: "refund",
    reason: "Crushed in transit",
  });
  return { approvalId: value.approval.id, exceptionId, url: value.approvalPage };
}

/** What a person does: open the page, sign in, and press a button. */
async function confirmAsPerson(
  approvalId: string,
  decision: "approve" | "reject" = "approve",
  browser = new Browser(send),
): Promise<string> {
  const html = await (await openApproval(browser, approvalId)).text();
  const response = await browser.post(`${MCP_ORIGIN}/approvals/${approvalId}`, [
    ["csrf", hiddenField(html, "csrf")],
    ["decision", decision],
  ]);
  expect(response.status).toBe(200);
  return tokenOnPage(await response.text());
}

function decide(approvalId: string, confirmationToken?: string, decision = "approve") {
  const input = { approvalId, decision, reason: "Photos match the claim" };
  return callTool(
    approver,
    "decide_approval",
    confirmationToken === undefined ? input : { ...input, confirmationToken },
  );
}

describe("human confirmation, end to end", () => {
  it("propose, confirm on the web page, then decide: the exception is resolved and the chain verifies", async () => {
    const { approvalId, exceptionId, url } = await propose();
    expect(url).toBe(`${MCP_ORIGIN}/approvals/${approvalId}`);

    const decided = await decide(approvalId, await confirmAsPerson(approvalId));

    expect(decided.isError).toBe(false);
    expect(decided.value).toMatchObject({
      exception: { id: exceptionId, status: "resolved" },
      approval: { status: "approved", proposedBy: "demo-operator", decidedBy: "demo-approver" },
    });
    expect((await events()).slice(-4).map((e) => [e.action, e.actor, e.target_id])).toEqual([
      ["action_proposed", "demo-operator", approvalId],
      ["confirmation_issued", "demo-approver", approvalId],
      ["action_approved", "demo-approver", approvalId],
      ["exception_resolved", "demo-approver", exceptionId],
    ]);
    const verified = await callTool(approver, "verify_audit_chain", { tenantId: TENANT });
    expect(verified.value).toEqual({ valid: true, firstBadSeq: null });
  });

  it("a rejection reopens the exception", async () => {
    const { approvalId } = await propose();
    const token = await confirmAsPerson(approvalId, "reject");
    expect(codeOf(await decide(approvalId, token, "approve"))).toBe("confirmation_mismatch");
    expect((await decide(approvalId, token, "reject")).value.exception.status).toBe("open");
  });

  it("an approver's MCP session alone cannot approve: the token is required", async () => {
    const { approvalId } = await propose();
    expect(codeOf(await decide(approvalId))).toBe("confirmation_required");
    expect(codeOf(await decide(approvalId, "gkc_invented"))).toBe("confirmation_invalid");
    expect((await store().getApproval(TENANT, approvalId))?.status).toBe("pending");
  });

  it("refuses an expired confirmation token", async () => {
    const { approvalId } = await propose();
    const token = await confirmAsPerson(approvalId);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60 * 1000 });
    expect(codeOf(await decide(approvalId, token))).toBe("confirmation_expired");
    expect((await store().getApproval(TENANT, approvalId))?.status).toBe("pending");
  });

  it("refuses a reused confirmation token, so a decision cannot run twice", async () => {
    const { approvalId, exceptionId } = await propose();
    const token = await confirmAsPerson(approvalId);
    const both = await Promise.all([decide(approvalId, token), decide(approvalId, token)]);
    expect(both.map(codeOf).sort()).toEqual(["confirmation_used", null]);
    expect(codeOf(await decide(approvalId, token))).toBe("confirmation_used");
    const resolved = (await events()).filter(
      (e) => e.action === "exception_resolved" && e.target_id === exceptionId,
    );
    expect(resolved).toHaveLength(1);
  });

  it("refuses a confirmation token made for another approval", async () => {
    const [first, second] = [await propose(), await propose()];
    const token = await confirmAsPerson(first.approvalId);
    expect(codeOf(await decide(second.approvalId, token))).toBe("confirmation_mismatch");
  });

  it("double decide: the page offers no buttons and refuses a second confirmation", async () => {
    const { approvalId } = await propose();
    const browser = new Browser(send);
    const url = `${MCP_ORIGIN}/approvals/${approvalId}`;
    const html = await (await openApproval(browser, approvalId)).text();
    await decide(approvalId, await confirmAsPerson(approvalId, "approve", browser));

    expect(await (await browser.get(url)).text()).not.toContain("<form");
    const again = await browser.post(url, [
      ["csrf", hiddenField(html, "csrf")],
      ["decision", "reject"],
    ]);
    expect(again.status).toBe(409);
  });
});

describe("who can use the approval page", () => {
  it("an MCP access token does not work as an approval page session", async () => {
    const { approvalId } = await propose();
    const url = `${MCP_ORIGIN}/approvals/${approvalId}`;
    const model = new Browser(send);
    model.setCookie(url, SESSION, approver);
    expect(locationOf(await model.get(url))).toContain(`${ISSUER}/authorize?`);
    expect((await model.post(url, [["decision", "approve"]])).status).toBe(401);

    const withBearer = await send(
      new Request(url, { headers: { Authorization: `Bearer ${approver}` }, redirect: "manual" }),
    );
    expect(withBearer.status).toBe(303);
  });

  it("the approval page's own token does not work at the MCP endpoint", async () => {
    const { approvalId, url } = await propose();
    const browser = new Browser(send);
    await openApproval(browser, approvalId);
    const pageToken = browser.cookie(url, SESSION) ?? "";
    expect(pageToken).not.toBe("");
    expect((await callTool(pageToken, "list_exceptions")).status).toBe(401);
  });

  it("an operator cannot sign in to the approval page", async () => {
    const { approvalId } = await propose();
    expect((await openApproval(new Browser(send), approvalId, "demo-operator")).status).toBe(403);
  });

  it("maker-checker: a proposer who became an approver can neither confirm nor decide", async () => {
    const { approvalId } = await propose();
    // As if the approver had made this proposal themselves before their role changed.
    await bindings.DB.prepare("UPDATE approvals SET proposed_by = 'demo-approver' WHERE id = ?1")
      .bind(approvalId)
      .run();
    const browser = new Browser(send);
    const other = await propose();
    await openApproval(browser, other.approvalId);
    const page = await (await openApproval(browser, approvalId)).text();
    expect(page).toContain("You can't decide this approval.");
    // Even with a form copied from an approval they may decide, the confirmation is refused.
    const csrf = hiddenField(await (await openApproval(browser, other.approvalId)).text(), "csrf");
    const otherUrl = `${MCP_ORIGIN}/approvals/${other.approvalId}`;
    await bindings.DB.prepare("UPDATE approvals SET proposed_by = 'demo-approver' WHERE id = ?1")
      .bind(other.approvalId)
      .run();
    const refused = await browser.post(otherUrl, [["csrf", csrf], ["decision", "approve"]]);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("someone else must decide it");
    expect(codeOf(await decide(approvalId, "gkc_any"))).toBe("self_approval_forbidden");
  });
});

describe("forged approval forms", () => {
  it("refuses a missing or wrong CSRF token, another approval's token and another site", async () => {
    const [target, other] = [await propose(), await propose()];
    const browser = new Browser(send);
    const url = `${MCP_ORIGIN}/approvals/${target.approvalId}`;
    const csrf = hiddenField(await (await openApproval(browser, target.approvalId)).text(), "csrf");
    const otherCsrf = hiddenField(await (await openApproval(browser, other.approvalId)).text(), "csrf");
    const approve: [string, string] = ["decision", "approve"];

    expect((await browser.post(url, [approve])).status).toBe(403);
    expect((await browser.post(url, [["csrf", "0".repeat(64)], approve])).status).toBe(403);
    expect((await browser.post(url, [["csrf", otherCsrf], approve])).status).toBe(403);
    const evil = "https://evil.example.test";
    expect((await browser.post(url, [["csrf", csrf], approve], evil)).status).toBe(403);
    expect(
      (await events()).some(
        (e) => e.action === "confirmation_issued" && e.target_id === target.approvalId,
      ),
    ).toBe(false);
  });

  it("refuses a sign-in callback with the wrong state or issuer, or without its cookie", async () => {
    const { url } = await propose();
    // A real code each time, so that only the changed value can be the reason for a refusal.
    const callbackFor = async (browser: Browser) => {
      const consent = await openConsent(browser, locationOf(await browser.get(url)), "demo-approver");
      return new URL(locationOf(await allow(browser, consent, ["approval:confirm"])));
    };
    for (const [name, value] of [
      ["state", "wrong"],
      ["iss", "https://evil.example.test"],
      ["code", "wrong"],
    ] as const) {
      const browser = new Browser(send);
      const callback = await callbackFor(browser);
      callback.searchParams.set(name, value);
      expect((await browser.get(callback.href)).status, name).toBe(400);
      expect(browser.cookie(url, SESSION), name).toBeUndefined();
    }

    // Someone else's genuine callback link must not sign this browser in as them.
    const attacker = new Browser(send);
    const link = (await callbackFor(attacker)).href;
    const victim = new Browser(send);
    expect((await victim.get(link)).status).toBe(400);
    expect(victim.cookie(url, SESSION)).toBeUndefined();
    expect((await attacker.get(link)).status).toBe(303);
  });

  it("escapes what other people wrote, allows no scripts and cannot be framed", async () => {
    const exceptionId = await openException();
    await bindings.DB.prepare("UPDATE exceptions SET description = ?1 WHERE id = ?2")
      .bind(`<script>alert(1)</script>`, exceptionId)
      .run();
    const { value } = await callTool(operator, "propose_action", {
      exceptionId,
      resolution: "refund",
      reason: `"><img src=x onerror=alert(1)>`,
    });
    const page = await openApproval(new Browser(send), value.approval.id);
    const html = await page.text();
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toMatch(/<script|<img/);
    const policy = page.headers.get("Content-Security-Policy");
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(page.headers.get("Cache-Control")).toBe("no-store");
  });
});
