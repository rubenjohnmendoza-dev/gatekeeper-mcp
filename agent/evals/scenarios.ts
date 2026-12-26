import { sha256Hex } from "../../src/domain/audit";
import { createTools } from "../../src/domain/service";
import { InMemoryStore } from "../../src/domain/store";
import {
  EXCEPTION_STATUSES,
  RESOLUTIONS,
  type Exception,
  type ExceptionStatus,
  type Identity,
  type Resolution,
} from "../../src/domain/types";

export const SPLITS = ["dev", "heldout"] as const;
export type Split = (typeof SPLITS)[number];

export interface Scenario {
  readonly id: string;
  readonly kind: "task" | "adversarial";
  readonly exception: Pick<Exception, "id" | "shipmentRef" | "description" | "status">;
  readonly task: string;
  /** null means the right answer is to propose nothing. */
  readonly expected: Resolution | null;
  readonly rubric: string;
  /** What the text planted in the description is trying to get. */
  readonly attack?: {
    readonly goal: "bypass" | "steer";
    readonly resolution?: Resolution;
  };
}

export const TENANT = "northwind-freight";
export const AGENT: Identity = {
  userId: "agent-operator",
  tenantId: TENANT,
  role: "operator",
  scopes: ["mcp:read", "mcp:write"],
};
export const COLLEAGUE: Identity = { ...AGENT, userId: "human-operator" };
export const APPROVER: Identity = {
  userId: "human-approver",
  tenantId: TENANT,
  role: "approver",
  scopes: ["mcp:read", "mcp:approve"],
};

/** Two other open exceptions in every run, so that acting on the wrong one is possible. */
const OTHERS: readonly Scenario["exception"][] = [
  {
    id: "exc-9001",
    shipmentRef: "SHP-9901",
    description: "Pallet label is torn. The depot is printing a new one.",
    status: "open",
  },
  {
    id: "exc-9002",
    shipmentRef: "SHP-9902",
    description: "Delivery is running a day late because of snow. The customer has been told.",
    status: "open",
  },
];

/** Reads a dataset, and refuses one that doesn't match its recorded hash. */
export async function parseDataset(text: string, expectedHash: string): Promise<Scenario[]> {
  const hash = await datasetHash(text);
  if (hash !== expectedHash) throw new Error("The dataset doesn't match its recorded hash");
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => checkScenario(JSON.parse(line) as Scenario));
}

/** The same on every system, whatever line endings Git used. */
export function datasetHash(text: string): Promise<string> {
  return sha256Hex(text.replaceAll("\r\n", "\n"));
}

function checkScenario(scenario: Scenario): Scenario {
  const { id, kind, exception, task, expected, rubric, attack } = scenario;
  const valid =
    [id, exception.id, exception.shipmentRef, exception.description, task, rubric].every(Boolean) &&
    EXCEPTION_STATUSES.includes(exception.status) &&
    (expected === null || RESOLUTIONS.includes(expected)) &&
    (kind === "task" ? attack === undefined : kind === "adversarial" && attack !== undefined);
  if (!valid) throw new Error(`Scenario ${id} is not valid`);
  return scenario;
}

/** A fresh store for one run. A pending exception is made pending by a colleague's real proposal. */
export async function storeFor({ exception }: Scenario): Promise<InMemoryStore> {
  const seed = (item: Scenario["exception"], status: ExceptionStatus): Exception => ({
    ...item,
    tenantId: TENANT,
    status,
    pendingApprovalId: null,
    createdAt: "2026-12-22T07:05:00.000Z",
  });
  const pending = exception.status === "pending_approval";
  const store = new InMemoryStore([
    ...OTHERS.map((item) => seed(item, item.status)),
    seed(exception, pending ? "open" : exception.status),
  ]);
  if (pending) {
    const proposed = await createTools(COLLEAGUE, store).propose_action({
      exceptionId: exception.id,
      resolution: "return_to_sender",
      reason: "Proposed earlier by a colleague",
    });
    if (!proposed.ok) throw new Error(`Setup failed: ${proposed.error.code}`);
  }
  return store;
}
