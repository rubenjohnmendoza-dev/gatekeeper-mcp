import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import AuthServer, { type AuthEnv } from "../../../src/workers/auth/index";
import { ATTEMPT_WINDOW_MS } from "../../../src/workers/auth/attempt-counter";
import { AccessGate, MIN_CODE_LENGTH } from "../../../src/workers/auth/access-gate";
import { clientKey } from "../../../src/workers/shared/rate-limit";
import {
  ACCESS_CODE,
  authorizeRequest,
  Browser,
  connect,
  enterCode,
  ISSUER,
  locationOf,
  MCP_URL,
  openConsent,
  registerClient,
  withAddress,
  type Send,
} from "../browser";

const SIGN_IN = `${ISSUER}/signin`;
const PASS = "__Host-gatekeeper-demo-pass";
const SESSION = "__Host-gatekeeper-session";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The same Worker and storage, deployed with a different access code, or with none. */
function deployedWith(code: string | undefined) {
  const { DEMO_ACCESS_CODE: _, ...rest } = env as unknown as AuthEnv;
  const workerEnv: AuthEnv = code === undefined ? rest : { ...rest, DEMO_ACCESS_CODE: code };
  const worker = () => new AuthServer(createExecutionContext(), workerEnv);
  const send: Send = (request) => worker().fetch(withAddress(request));
  return { send, validate: (token: string) => worker().validateToken(MCP_URL, token) };
}

const open = deployedWith(ACCESS_CODE);

describe("demo access gate", () => {
  it("hides the demo users until the correct access code is entered", async () => {
    const browser = new Browser(open.send);
    const locked = await (await browser.get(SIGN_IN)).text();
    expect(locked).toContain('name="code"');
    expect(locked).not.toContain("demo-approver");

    const accepted = await enterCode(browser, `${SIGN_IN}?a=1`);
    expect(locationOf(accepted)).toBe(`${SIGN_IN}?a=1`);
    expect(await (await browser.get(SIGN_IN)).text()).toContain("demo-approver");
  });

  it("refuses a wrong access code, and never repeats or logs what was entered", async () => {
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const guesses = ["invented-wrong-guess", ACCESS_CODE.toUpperCase(), `${ACCESS_CODE} `, "", "x".repeat(300)];
    for (const guess of guesses) {
      const browser = new Browser(open.send);
      const response = await enterCode(browser, SIGN_IN, guess);
      const html = await response.text();
      expect(response.status, guess).toBe(403);
      expect(browser.cookie(SIGN_IN, PASS)).toBeUndefined();
      expect(html).not.toContain("demo-approver");
      if (guess) expect(html).not.toContain(guess);
    }
    await enterCode(new Browser(open.send), SIGN_IN);
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    expect(logged).toContain("access_code_refused");
    expect(logged).not.toContain("invented-wrong-guess");
    expect(logged).not.toContain(ACCESS_CODE);
  });

  it("choosing a user without the access code creates no session", async () => {
    const browser = new Browser(open.send);
    const response = await browser.post(SIGN_IN, [["user", "demo-approver"]]);
    expect(response.status).toBe(403);
    expect(browser.cookie(SIGN_IN, SESSION)).toBeUndefined();
  });

  it("refuses an access code form sent from another site", async () => {
    const browser = new Browser(open.send);
    const form: [string, string][] = [["code", ACCESS_CODE]];
    const response = await browser.post(`${SIGN_IN}/access`, form, "https://evil.example.test");
    expect(response.status).toBe(403);
    expect(browser.cookie(SIGN_IN, PASS)).toBeUndefined();
  });

  it("refuses a forged, altered or expired pass", async () => {
    const browser = new Browser(open.send);
    await enterCode(browser, SIGN_IN);
    const pass = browser.cookie(SIGN_IN, PASS) ?? "";
    expect(pass).not.toContain(ACCESS_CODE);
    const [expiresAt = "", mac = ""] = pass.split(".");
    for (const forged of [
      `${Number(expiresAt) + 1}.${mac}`,
      `${expiresAt}.${"0".repeat(64)}`,
      expiresAt,
      "",
    ]) {
      browser.setCookie(SIGN_IN, PASS, forged);
      expect(await (await browser.get(SIGN_IN)).text(), forged).toContain('name="code"');
    }
    browser.setCookie(SIGN_IN, PASS, pass);
    expect(await (await browser.get(SIGN_IN)).text()).toContain("demo-approver");
    vi.useFakeTimers({ toFake: ["Date"], now: Number(expiresAt) });
    expect(await (await browser.get(SIGN_IN)).text()).toContain('name="code"');
  });

  it("fails closed when the access code is unset or too short", async () => {
    const { access_token } = await connect(open.send, "demo-viewer", ["mcp:read"]);
    expect(await open.validate(access_token)).not.toBeNull();

    for (const code of [undefined, "", "x".repeat(MIN_CODE_LENGTH - 1)]) {
      const closed = deployedWith(code);
      const browser = new Browser(closed.send);
      expect((await browser.get(SIGN_IN)).status).toBe(503);
      expect((await enterCode(browser, SIGN_IN, code ?? "undefined")).status).toBe(503);
      expect((await browser.post(SIGN_IN, [["user", "demo-approver"]])).status).toBe(503);
      expect(await closed.validate(access_token)).toBeNull();
    }
    expect(new AccessGate("x".repeat(MIN_CODE_LENGTH)).isOpen).toBe(true);
  });

  it("changing the access code ends existing passes, sessions and tokens", async () => {
    const { access_token } = await connect(open.send, "demo-operator", ["mcp:read"]);
    const before = new Browser(open.send);
    const { url } = await authorizeRequest(await registerClient(open.send));
    expect((await openConsent(before, url, "demo-operator")).status).toBe(200);

    const rotated = deployedWith("a-different-test-only-code");
    const after = new Browser(rotated.send);
    for (const name of [PASS, SESSION]) after.setCookie(ISSUER, name, before.cookie(ISSUER, name) ?? "");

    expect(locationOf(await after.get(url))).toContain("/signin?");
    expect(await (await after.get(SIGN_IN)).text()).toContain('name="code"');
    expect(await rotated.validate(access_token)).toBeNull();
  });

  it("keeps the mark that ties a token to the access code out of what the MCP server sees", async () => {
    const { access_token } = await connect(open.send, "demo-viewer", ["mcp:read"]);
    expect((await open.validate(access_token))?.props).toEqual({
      userId: "demo-viewer",
      tenantId: "northwind-freight",
      role: "viewer",
    });
  });
});

describe("rate limits on the authorization server", () => {
  /** Sends one more than two windows can hold, in case a new minute starts partway through. */
  async function statuses(limit: number, makeRequest: () => Request): Promise<number[]> {
    const all: number[] = [];
    for (let i = 0; i < 2 * limit + 1; i += 1) all.push((await open.send(makeRequest())).status);
    return all;
  }
  const from = (ip: string) => ({ "CF-Connecting-IP": ip });
  const guess = (ip: string) =>
    new Request(`${SIGN_IN}/access`, {
      method: "POST",
      headers: { ...from(ip), Origin: ISSUER },
      body: new URLSearchParams({ code: "wrong" }),
    });

  it("access code guesses get 429 after exactly 10 in a minute, even all at once or if the next is right", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const ip = "192.0.2.10";
    const seen = await Promise.all(
      Array.from({ length: 25 }, async () => (await open.send(guess(ip))).status),
    );
    expect(seen.filter((status) => status === 403)).toHaveLength(10);
    expect(seen.filter((status) => status === 429)).toHaveLength(15);

    const right = new Browser((request) => open.send(withAddress(request, ip)));
    const refused = await enterCode(right, SIGN_IN);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(refused.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
    expect(right.cookie(SIGN_IN, PASS)).toBeUndefined();
    // Someone at another address is not affected.
    expect((await open.send(guess("192.0.2.11"))).status).toBe(403);
  });

  it("allows access code attempts again after the minute ends, and forgets the address", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const ip = "192.0.2.12";
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    for (let i = 0; i < 10; i += 1) await open.send(guess(ip));
    vi.setSystemTime(start + ATTEMPT_WINDOW_MS - 1);
    expect((await open.send(guess(ip))).status).toBe(429);
    // The next minute has its own 10 attempts, and its own limit.
    vi.setSystemTime(start + ATTEMPT_WINDOW_MS);
    for (let i = 0; i < 10; i += 1) expect((await open.send(guess(ip))).status).toBe(403);
    expect((await open.send(guess(ip))).status).toBe(429);

    const counter = (env as unknown as AuthEnv).CODE_ATTEMPTS.getByName(ip);
    expect(await runDurableObjectAlarm(counter)).toBe(true);
    await runInDurableObject(counter, (_, state) => {
      expect([...state.storage.kv.list()]).toEqual([]);
    });
  });

  it("each authorization route gets 429 after 60 in a minute, counted separately", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const ip = "192.0.2.20";
    const routes: [string, RequestInit][] = [
      ["/signin", {}],
      ["/authorize", {}],
      ["/oauth/register", { method: "POST" }],
      ["/oauth/token", { method: "POST" }],
      ["/.well-known/oauth-authorization-server", {}],
    ];
    for (const [route, init] of routes) {
      const seen = await statuses(60, () => new Request(`${ISSUER}${route}`, { ...init, headers: from(ip) }));
      expect(seen.slice(0, 60), route).not.toContain(429);
      expect(seen, route).toContain(429);
    }
  });

  it("counts one IPv6 network as one client, and other addresses apart", () => {
    const key = (ip?: string) => clientKey(new Request(ISSUER, ip ? { headers: from(ip) } : {}));
    expect(key("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(key("2001:0DB8:0001:0002:bbbb:0:0:9")).toBe("2001:db8:1:2::/64");
    expect(key("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(key("2001:db8:1:3::1")).not.toBe(key("2001:db8:1:2::1"));
    expect(key("192.0.2.1")).toBe("192.0.2.1");
    expect(key()).toBe("unknown");
  });
});
