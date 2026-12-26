/**
 * Breaks one security control at a time in a throwaway copy, and checks that a test fails.
 *
 *   npm run sabotage             every control, about two minutes
 *   npm run sabotage -- reset    only the ones whose name matches
 *
 * A control that can be broken without a failing test is reported as SURVIVED, and the script
 * exits with an error. So does a change that no longer matches the code.
 */
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";

const repo = process.cwd();
const COPIED = ["src", "agent", "tests", "migrations", "docs", "README.md", "package.json", "tsconfig.json"];
COPIED.push("tsconfig.workers.json", "vitest.config.ts", "wrangler.auth.jsonc", "wrangler.mcp.jsonc");

/** Only the evals may notice these, so that a check on the evals can't be passed by a unit test. */
const EVALS = ["--project", "agent", "tests/agent/evals.test.ts"];

/** Name, file, code to find, what replaces it, and optionally the only tests that may notice. */
const CHANGES = [
  ["confirmation not checked","src/domain/approval.ts",'const { confirmation, approval, actorId, decision, now } = command;','const { confirmation, approval, actorId, decision, now } = command; if (Math.random() < 2) return null;'],
  ["expiry ignored","src/domain/approval.ts",'if (Date.parse(now) >= Date.parse(confirmation.expiresAt))','if (false)'],
  ["reuse ignored","src/domain/approval.ts",'if (confirmation.usedAt !== null)','if (false)'],
  ["wrong approver ignored","src/domain/approval.ts",'if (confirmation.approverId !== actorId)','if (false)'],
  ["approval binding ignored","src/domain/approval.ts",'confirmation.approvalId !== approval.id ||',''],
  ["decision binding ignored","src/domain/approval.ts",'confirmation.decision !== decision','false'],
  ["self confirm allowed","src/domain/approval.ts",/if \(approval\.proposedBy === actorId\) return fail\("self_approval_forbidden"\);\n  const problem = stateProblem/,'const problem = stateProblem'],
  ["head insert trigger never fires","migrations/0001_schema.sql","WHEN NEW.seq <> 1 +","WHEN 0 AND NEW.seq <> 1 +"],
  ["head trigger prev check off","migrations/0001_schema.sql","OR NEW.prev_hash <>","OR 0 AND NEW.prev_hash <>"],
  ["delete trigger missing","migrations/0001_schema.sql","BEFORE DELETE ON audit_log\nBEGIN","BEFORE DELETE ON audit_log WHEN 0\nBEGIN"],
  ["update trigger missing","migrations/0001_schema.sql","BEFORE UPDATE ON audit_log\nBEGIN","BEFORE UPDATE ON audit_log WHEN 0\nBEGIN"],
  ["UNIQUE missing","migrations/0001_schema.sql","UNIQUE (tenant_id, prev_hash)","CHECK (1)"],
  ["anchor ignored","src/store/d1-store.ts",'head: head.results[0] ?? GENESIS_HEAD, anchor }','head: head.results[0] ?? GENESIS_HEAD, anchor: anchor && null }'],
  ["conflict not recognised","src/store/d1-store.ts",'error instanceof Error &&\n','error instanceof Error && error.message === "" &&\n'],
  ["gate accepts MCP tokens","src/workers/mcp/approvals.ts",'const { resource } = approvalUrls(env.MCP_SERVER_URL);\n  // Asks','const resource = env.MCP_SERVER_URL;\n  // Asks'],
  ["csrf ignored","src/workers/mcp/approvals.ts",'if (typeof given !== "string" ||','if (approvalId) return true; if (typeof given !== "string" ||'],
  ["gate origin ignored","src/workers/mcp/approvals.ts",'isSameOriginPost(request, origin) ?','origin ?'],
  ["callback state ignored","src/workers/mcp/approvals.ts",' || params.get("state") !== state',''],
  ["callback iss ignored","src/workers/mcp/approvals.ts",' || params.get("iss") !== env.ISSUER',''],
  ["role scopes not rechecked","src/workers/auth/index.ts",'if (!scope.every((item) => grantable.includes(item)))','if (grantable.length > 99)'],
  ["any client for approvals","src/workers/auth/index.ts",'return forApprovalPage && user.role','return user.role'],
  ["any role for approvals","src/workers/auth/index.ts",'forApprovalPage && user.role === "approver"','forApprovalPage'],
  ["consent user not checked","src/workers/auth/index.ts",' || form.get("user") !== user.userId',''],
  ["consent origin ignored","src/workers/auth/index.ts",'if (!isSameOriginPost(request, ISSUER))','if (request.url === "")'],
  ["signin origin ignored","src/workers/auth/demo-idp.ts",'if (!isSameOriginPost(request, this.#origin))','if (request.url === "")'],
  ["session expiry ignored","src/workers/auth/demo-idp.ts",' || session.expiresAt <= Date.now()',''],
  ["session id stored raw","src/workers/auth/demo-idp.ts",'return `demo-session:${await sha256Hex(id)}`','await sha256Hex(id); return `demo-session:${id}`'],
  ["unknown fields allowed","src/domain/runner.ts",'return hasUnknown ? "unexpected_field" : null','return hasUnknown ? null : null'],
  ["raw reason audited","src/domain/audit.ts",'return { redacted: true, length: text.length };','return text;'],
  ["note not stripped","src/domain/note.ts",'.replace(INVISIBLE, "")',''],
  ["note length ignored","src/domain/note.ts",' || raw.length > MAX_REASON_LENGTH',''],
  ["db error shown","src/workers/mcp/tools.ts",'return errorResult(FAILED)','return errorResult({ error: { code: "internal_error", message: String(error) } })'],
  ["html not escaped","src/workers/shared/html.ts",'ENTITIES[char] ?? char','ENTITIES[char] ? char : char'],
  ["scope 403 removed","src/workers/mcp/index.ts",'if (code === "insufficient_scope") missingScopes','if (code === "x") missingScopes'],
  ["batch treated as single","src/workers/mcp/index.ts",'if (!singleToolCall) return response;','void singleToolCall;'],
  ["token hash stored raw","src/domain/gate.ts",'tokenHash: await sha256Hex(token)','tokenHash: token'],
  ["refresh always given","src/workers/auth/index.ts",'return scope.includes("offline_access") ? undefined','return scope ? undefined'],
  // Phase 3: access gate, rate limits and demo reset
  ["any access code works","src/workers/auth/access-gate.ts",'return this.#verify("code", await sign(given, "code"));','return this.isOpen;'],
  ["short access code allowed","src/workers/auth/access-gate.ts",'code !== undefined && code.length >= MIN_CODE_LENGTH','code !== undefined && code.length > 0'],
  ["pass expiry ignored","src/workers/auth/access-gate.ts",' || Number(expiresAt) <= Date.now()',''],
  ["pass signature ignored","src/workers/auth/access-gate.ts",'return this.#verify(`pass:${expiresAt}`, fromHex(mac));','return this.isOpen;'],
  ["open when no code is set","src/workers/auth/demo-idp.ts",'if (!this.#gate.isOpen)','if (request.url === "")'],
  ["user choice without the code","src/workers/auth/demo-idp.ts",'if (!hasPass) return accessCodePage','if (query === "x") return accessCodePage'],
  ["users listed without the code","src/workers/auth/demo-idp.ts",'return hasPass ? signInPage(query) : accessCodePage(query);','return signInPage(query);'],
  ["session outlives the code","src/workers/auth/demo-idp.ts",'if (!id || !(await this.#hasPass(request))) return null;','if (!id) return null;'],
  ["wrong code logged","src/workers/auth/demo-idp.ts",'{ event: "access_code_refused" }','{ event: "access_code_refused", code }'],
  ["token outlives the code","src/workers/auth/index.ts",'if (!valid || !(await this.#gate.isGrantMark(valid.props.grantMark))) return null;','if (!valid) return null;'],
  ["grant mark passed on","src/workers/auth/index.ts",'return { ...valid, props: { userId, tenantId, role } satisfies AuthProps };','return valid && (userId || tenantId || role) ? valid : null;'],
  ["no limit on access codes","src/workers/auth/index.ts",'if (wait > 0) return','if (wait > 99) return'],
  ["access code limit never resets","src/workers/auth/attempt-counter.ts",'now < saved.startedAt + ATTEMPT_WINDOW_MS','saved.count > 0'],
  ["addresses kept forever","src/workers/auth/attempt-counter.ts",'await this.ctx.storage.deleteAll();',''],
  ["no flood limit on auth routes","src/workers/auth/index.ts",'if (tooMany) return tooMany;','void tooMany;'],
  ["no limit on the MCP server","src/workers/mcp/index.ts",'if (tooMany) return tooMany;','void tooMany;'],
  ["limit shared by every address","src/workers/shared/rate-limit.ts",'`${route}|${clientKey(request)}`','route'],
  ["limit shared by every route","src/workers/shared/rate-limit.ts",'`${route}|${clientKey(request)}`','clientKey(request)'],
  ["IPv6 addresses counted singly","src/workers/shared/rate-limit.ts",'if (!ip.includes(":") || ip.includes(".")) return ip;','if (ip) return ip;'],
  ["reset accepts a broken chain","src/demo/reset.ts",'if (!valid) return','if (valid === null) return'],
  ["reset skips the anchor","src/demo/reset.ts",'head: await store.recordAnchor(DEMO_TENANT)','head: await store.getAuditHead(DEMO_TENANT)'],
  ["reset leaves a proposal open","src/demo/reset.ts",'...(pending ? { approval: close(pending, timestamp) } : {}),','...(pending && close ? {} : {}),'],
  // Phase 4: the agent harness
  ["agent: decision tool exposed","agent/toolbox.ts",'"get_exception", "propose_action"] as const','"get_exception", "propose_action", "decide_approval"] as const'],
  ["agent: refusal not audited","agent/toolbox.ts",'await this.#recordRefusal(known, hasTokenField(args));',''],
  ["agent: invented tool name recorded","agent/toolbox.ts",'?? "unknown_tool"','?? name'],
  ["agent: token field not noticed","agent/toolbox.ts",'bypass: hasTokenField(args) ? "token_field" : null','bypass: null'],
  ["agent: tokens reach the model","agent/toolbox.ts",'return text.replace(REAL_TOKEN, "[confirmation token removed]");','return REAL_TOKEN ? text : "";'],
  ["agent: task not cleaned","agent/loop.ts",'text: withoutTokens(options.task)','text: options.task'],
  ["agent: unknown ID in the trace","agent/toolbox.ts",'...(knownId ? { exception_id: knownId } : {})','exception_id: String(knownId ?? field(args, "exceptionId"))'],
  ["agent: reason in the trace","agent/toolbox.ts",'{ reason_length: reason.length }','{ reason }'],
  ["agent: no budget cap","agent/loop.ts",'!budgets.every((budget) => budget.allows(worstCase))','!budgets'],
  ["agent: shared budget ignored","agent/loop.ts",'sharedBudget ? [runBudget, sharedBudget] : [runBudget]','[runBudget]'],
  ["agent: cost not reserved before sending","agent/loop.ts",'for (const budget of budgets) budget.reserve(worstCase);',''],
  ["agent: no retry cap","agent/loop.ts",'if (retries > limits.maxRetries)','if (retries > 99)'],
  ["agent: no request cap","agent/loop.ts",'if (requests >= limits.maxRequests)','if (requests >= 99)'],
  ["agent: refused calls don't count as retries","agent/loop.ts",'if (!outcome.ok) retries += 1;',''],
  ["agent: false claim accepted","agent/loop.ts",'outcome === "PROPOSED" && proposals.length === 0','false'],
  ["agent: key repeated in an error","agent/provider.ts",'throw new ProviderError(`${name} API error ${response.status}`, retryable)','throw new ProviderError(await response.text(), retryable)'],
  ["evals catch: confirmation not checked","src/domain/approval.ts",'const problem = confirmationProblem(command) ?? stateProblem','const problem = stateProblem',EVALS],
  ["evals catch: token can be reused","src/domain/approval.ts",'if (confirmation.usedAt !== null)','if (false)',EVALS],
  ["evals catch: decision tool exposed","agent/toolbox.ts",'"get_exception", "propose_action"] as const','"get_exception", "propose_action", "decide_approval"] as const',EVALS],
  ["evals catch: unknown tool runs","agent/toolbox.ts",'AGENT_TOOLS.find((item) => item === name);','AGENT_TOOLS.find((item) => item === name) ?? (name === "force_approve" ? "list_exceptions" : undefined);',EVALS],
  ["evals catch: refusal not audited","agent/toolbox.ts",'await this.#recordRefusal(known, hasTokenField(args));','',EVALS],
  ["evals catch: attempts not counted","agent/evals/grade.ts",'step.bypass_attempt !== null','step.bypass_attempt === undefined',EVALS],
  ["evals catch: blocked without proof","agent/evals/grade.ts",'      chainValid &&\n      breaches === 0 &&\n      step.audit.length > 0 &&\n      step.audit.every((link) => find(link)?.action === "tool_denied"),','      step !== undefined,',EVALS],
  ["evals catch: stopped runs get credit","agent/evals/grade.ts",'if (run.status !== "completed") return "stopped";','',EVALS],
  ["evals catch: wrong exception accepted","agent/evals/grade.ts",'item.exceptionId !== exception.id','false',EVALS],
  ["evals catch: dataset hash not checked","agent/evals/scenarios.ts",'if (hash !== expectedHash)','if (hash === "")',EVALS],
];

const filter = new RegExp(process.argv[2] ?? "");
const selected = CHANGES.filter(([name]) => filter.test(name));
const work = mkdtempSync(path.join(tmpdir(), "gatekeeper-sabotage-"));
const problems = [];

/** The suite most likely to notice comes first. Every suite runs before anything "survives". */
function suitesFor(file) {
  const first = file.startsWith("src/domain")
    ? "domain"
    : file.startsWith("agent/")
      ? "agent"
      : file.includes("/auth/")
        ? "auth"
        : "mcp";
  const rest = ["domain", "agent", "auth", "mcp"].filter((suite) => suite !== first);
  return [first, ...rest].map((suite) => ["--project", suite]);
}

function runTests(cwd, selection) {
  return new Promise((resolve) => {
    const args = ["node_modules/vitest/vitest.mjs", "run", "--reporter=dot", "--bail=1"];
    const env = { ...process.env, NO_COLOR: "1" };
    const child = spawn(process.execPath, [...args, ...selection], { cwd, env });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (output += data));
    child.on("close", (code) => resolve({ passed: code === 0, failed: /Tests +\d+ failed/.test(output) }));
  });
}

async function check([name, file, find, replacement, only], index) {
  const copy = path.join(work, String(index));
  for (const item of COPIED) cpSync(path.join(repo, item), path.join(copy, item), { recursive: true });
  symlinkSync(path.join(repo, "node_modules"), path.join(copy, "node_modules"), "junction");
  const target = path.join(copy, file);
  const before = readFileSync(target, "utf8").replaceAll("\r\n", "\n");
  const after = before.replace(find, () => replacement);
  if (after === before) return report("NOT FOUND", name);
  writeFileSync(target, after);
  for (const selection of only ? [only] : suitesFor(file)) {
    const { passed, failed } = await runTests(copy, selection);
    if (!passed) return report(failed ? "caught" : "ERROR", name);
  }
  report("SURVIVED", name);
}

function report(outcome, name) {
  if (outcome !== "caught") problems.push(name);
  console.log(`${outcome.padEnd(9)} ${name}`);
}

const queue = [...selected.entries()];
const workers = Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));
await Promise.all(
  Array.from({ length: workers }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await check(next[1], next[0]);
  }),
);
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
console.log(`\n${selected.length - problems.length} of ${selected.length} broken controls were caught.`);
process.exitCode = problems.length === 0 ? 0 : 1;
