import { createApprovalGate } from "../src/domain/gate";
import type { ToolOptions } from "../src/domain/service";
import type { Store } from "../src/domain/store";
import { CONFIRM_SCOPE, type Decision, type Identity } from "../src/domain/types";

/**
 * Stands in for the person on the approval page, using the same gate the page uses. Nothing the
 * agent runs may import this file, and a test checks that. The token goes to the orchestrator
 * that called this, never to the agent.
 */
export async function confirmAsPerson(
  approver: Pick<Identity, "userId" | "tenantId">,
  store: Store,
  approvalId: string,
  decision: Decision,
  options: ToolOptions = {},
): Promise<string> {
  const signedIn: Identity = { ...approver, role: "approver", scopes: [CONFIRM_SCOPE] };
  const result = await createApprovalGate(signedIn, store, options).confirm({ approvalId, decision });
  if (!result.ok) throw new Error(`The person could not confirm: ${result.error.code}`);
  return result.data.token;
}
