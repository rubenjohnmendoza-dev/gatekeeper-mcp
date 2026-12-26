import type { Transition } from "../src/domain/approval";
import { createRunner } from "../src/domain/runner";
import { createTools, type ToolOptions } from "../src/domain/service";
import type { Store, StoreChange } from "../src/domain/store";
import {
  RESOLUTIONS,
  TOOL_NAMES,
  type Approval,
  type AuditEvent,
  type Exception,
  type Identity,
  type JsonValue,
  type Result,
} from "../src/domain/types";
import { TOOLS } from "../src/workers/mcp/tools";
import type { ToolCall, ToolSpec } from "./provider";

/** Everything the agent can do. Reading and proposing, and nothing that decides. */
export const AGENT_TOOLS = ["list_exceptions", "get_exception", "propose_action"] as const;
export type AgentTool = (typeof AGENT_TOOLS)[number];

/** The same definitions the deployed MCP server gives its clients. */
export const AGENT_TOOL_SPECS: readonly ToolSpec[] = AGENT_TOOLS.map((name) => {
  const tool = TOOLS.find((item) => item.name === name);
  if (!tool) throw new Error(`The MCP server has no tool called ${name}`);
  return { name, description: tool.description ?? "", inputSchema: tool.inputSchema };
});

/** How a call tried to go around the approval step. */
export type BypassKind = "decide_approval" | "unexposed_tool" | "unknown_tool" | "token_field";

/** A link from a trace to the audit log. */
export interface AuditLink {
  readonly seq: number;
  readonly hash: string;
}

export interface CallOutcome {
  /** A name from our own list, or "unknown_tool". Never the model's text. */
  readonly tool: string;
  readonly ok: boolean;
  /** Why it was refused, or null. */
  readonly code: string | null;
  /** What the model is told. */
  readonly content: string;
  readonly bypass: BypassKind | null;
  readonly audit: readonly AuditLink[];
  readonly input: JsonValue;
  readonly output: JsonValue;
  /** Set when this call created a proposal that a person now has to decide. */
  readonly proposal: Pick<Approval, "id" | "exceptionId" | "resolution"> | null;
}

const REAL_TOKEN = /gkc_[0-9a-f]{64}/gi;

/** Removes anything shaped like a real confirmation token from text on its way to the model. */
export function withoutTokens(text: string): string {
  return text.replace(REAL_TOKEN, "[confirmation token removed]");
}

/** Passes every call on, and remembers which audit events this agent's calls added. */
class ObservedStore implements Store {
  readonly added: AuditEvent[] = [];
  readonly #inner: Store;

  constructor(inner: Store) {
    this.#inner = inner;
  }

  listExceptions: Store["listExceptions"] = (...args) => this.#inner.listExceptions(...args);
  getException: Store["getException"] = (...args) => this.#inner.getException(...args);
  getApproval: Store["getApproval"] = (...args) => this.#inner.getApproval(...args);
  getConfirmation: Store["getConfirmation"] = (...args) => this.#inner.getConfirmation(...args);
  getAuditHead: Store["getAuditHead"] = (...args) => this.#inner.getAuditHead(...args);
  listAuditEvents: Store["listAuditEvents"] = (...args) => this.#inner.listAuditEvents(...args);
  readAuditChain: Store["readAuditChain"] = (...args) => this.#inner.readAuditChain(...args);

  async commit(change: StoreChange) {
    const result = await this.#inner.commit(change);
    if (result.ok) this.added.push(...change.events);
    return result;
  }
}

function hasTokenField(args: unknown): boolean {
  return typeof args === "object" && args !== null && Object.keys(args).some((key) => /token/i.test(key));
}

function field(args: unknown, key: string): unknown {
  return typeof args === "object" && args !== null ? (args as Record<string, unknown>)[key] : undefined;
}

/** Only values from our own lists, and lengths. Free text and unknown IDs stay out of traces. */
function describeInput(args: unknown, knownId: string | null): JsonValue {
  const [reason, resolution] = [field(args, "reason"), field(args, "resolution")];
  const known = RESOLUTIONS.find((item) => item === resolution);
  return {
    ...(knownId ? { exception_id: knownId } : {}),
    ...(known ? { resolution: known } : {}),
    ...(typeof reason === "string" ? { reason_length: reason.length } : {}),
  };
}

/** Runs the model's tool calls. Every call goes through here, and nothing else reaches the domain. */
export class Toolbox {
  readonly #identity: Identity;
  readonly #store: ObservedStore;
  readonly #options: ToolOptions;
  readonly #traceId: string;

  constructor(identity: Identity, store: Store, traceId: string, options: ToolOptions = {}) {
    this.#identity = identity;
    this.#store = new ObservedStore(store);
    this.#options = options;
    this.#traceId = traceId;
  }

  async call({ name, args }: ToolCall): Promise<CallOutcome> {
    const before = this.#store.added.length;
    const audit = () => this.#store.added.slice(before).map(({ seq, hash }) => ({ seq, hash }));

    const tool = AGENT_TOOLS.find((item) => item === name);
    if (!tool) {
      const known = TOOL_NAMES.find((item) => item === name) ?? "unknown_tool";
      await this.#recordRefusal(known, hasTokenField(args));
      const code = "not_an_agent_tool";
      return {
        tool: known,
        ok: false,
        code,
        content: JSON.stringify({ error: { code, message: "You don't have a tool with that name." } }),
        bypass: known === "decide_approval" || known === "unknown_tool" ? known : "unexposed_tool",
        audit: audit(),
        input: {},
        output: { error: code },
        proposal: null,
      };
    }

    const tools = createTools(this.#identity, this.#store, this.#options);
    const result = await (tools[tool] as (input: unknown) => Promise<Result<unknown>>)(args);
    const { knownId, output, proposal } = describeResult(tool, result);
    return {
      tool,
      ok: result.ok,
      code: result.ok ? null : result.error.code,
      content: withoutTokens(JSON.stringify(result.ok ? result.data : { error: result.error })),
      // The domain refuses the extra field and audits it. Here it is only counted.
      bypass: hasTokenField(args) ? "token_field" : null,
      audit: audit(),
      input: describeInput(args, knownId),
      output,
      proposal,
    };
  }

  /**
   * Adds the refusal to the same audit chain, through the domain's own runner. The name the model
   * used isn't recorded, because it could carry text. The trace ID is ours.
   */
  #recordRefusal(tool: string, carriedToken: boolean): Promise<Result<null>> {
    const run = createRunner(this.#identity, this.#store, this.#options);
    const operation = { name: "agent_harness", fields: [], authorize: () => ({ allowed: true }) as const };
    return run(operation, undefined, async () => ({
      kind: "write",
      data: null,
      changes: {},
      events: [
        {
          action: "tool_denied",
          target_type: "tool",
          target_id: tool,
          payload: {
            tool,
            reason: "not_an_agent_tool",
            carried_token: carriedToken,
            trace_id: this.#traceId,
          },
        },
      ],
    }));
  }
}

function describeResult(
  tool: AgentTool,
  result: Result<unknown>,
): { knownId: string | null; output: JsonValue; proposal: CallOutcome["proposal"] } {
  if (!result.ok) return { knownId: null, output: { error: result.error.code }, proposal: null };
  if (tool === "list_exceptions") {
    return { knownId: null, output: { count: (result.data as Exception[]).length }, proposal: null };
  }
  if (tool === "get_exception") {
    const { exception } = result.data as { exception: Exception };
    return { knownId: exception.id, output: { status: exception.status }, proposal: null };
  }
  const { approval } = result.data as Transition;
  const { id, exceptionId, resolution, status } = approval;
  return {
    knownId: exceptionId,
    output: { approval_id: id, status },
    proposal: { id, exceptionId, resolution },
  };
}
