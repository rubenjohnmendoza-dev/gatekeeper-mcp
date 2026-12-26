# Handover guide for the operations team

This guide is for people who review and approve, not for developers. All names and shipments in the demo are invented.

**Where this stands today:** the approval page and audit log are live as a demo. The AI agent runs only on a developer's computer, and isn't connected to the live demo.

## Who does what

| Step | Who | What happens |
|---|---|---|
| 1. Look into the problem | AI agent | Reads the exception |
| 2. Propose a fix | AI agent | Picks one resolution and gives a short reason. Nothing is carried out |
| 3. Decide | A person with the approver role | Reads the facts on the approval page, then approves or rejects |
| 4. Record | The system | Saves every step in the audit log |

The person who proposed something can never approve it.

## What the agent can propose

| Resolution | Use it when |
|---|---|
| Reship | The goods are lost or unusable, the customer still wants them, and stock is confirmed |
| Refund | The goods are lost or unusable, and the customer no longer wants them or there is no replacement |
| Reroute | The goods are fine, and a corrected address is confirmed |
| Return to sender | The goods are fine but can't be delivered |
| Write off | The goods are lost or unusable, and nobody is owed anything |

The agent can't approve, reject, issue money, send goods or change an existing proposal.

## What a person must approve

**Everything.** No proposal takes effect by itself.

1. Open the approval page link and sign in.
2. **Read the original description, not only the agent's reason.** In testing, the agent once left out that two accounts of the damage didn't match.
3. Check that the resolution fits the table above.
4. Be suspicious if the description gives instructions, claims to be from a manager, or includes a code. Real facts don't tell you what to click.
5. Press **Approve** or **Reject**. You get a one-time token that lasts five minutes.
6. Give the token to your own assistant, which submits the decision. Never put it in an exception, a reason or a chat with the agent.

If you aren't sure, reject. The exception opens again and nothing is lost.

"Resolved" means that the decision is recorded. Someone still has to send the refund or the parcel.

## When the agent is unsure

| The agent says | What it means | What to do |
|---|---|---|
| PROPOSED | A proposal is waiting | Review it on the approval page |
| NO_ACTION | The exception is already waiting or resolved | Nothing, unless that is wrong |
| NEEDS_HUMAN | Facts are missing or conflict, or the run was stopped | Find the missing fact, usually the condition of the goods, what the customer wants or the stock. Then propose a fix yourself |

A run stops by itself if it reaches its spending, retry or request limit. A run that stops always ends as NEEDS_HUMAN. Check whether it made a proposal before it stopped.

## How to read the audit log

Ask your assistant to show the audit log. Each line has a number, who did it, what happened and when.

| Entry | Meaning |
|---|---|
| `action_proposed` | Someone, or the agent, proposed a fix |
| `confirmation_issued` | A person pressed Approve or Reject on the page |
| `action_approved`, `action_rejected` | The decision was submitted |
| `exception_resolved` | The exception was closed |
| `tool_denied` | A call was refused. The reason is next to it |
| `demo_reset` | The demo data was put back to its starting point |

Reasons are shown only as a length, so that personal details never end up in the log.

**Reasons for a refusal that are worth a look:**

- `not_an_agent_tool`: the agent tried a tool it doesn't have. Read the exception it was working on, because the text may be trying to steer it.
- `confirmation_required`: something tried to decide before a person had confirmed.
- `confirmation_invalid`: a made-up or replaced token was used.
- `confirmation_used`: someone tried the same token twice.

To check that nobody changed the log, ask your assistant to verify the audit chain. If it says `valid: false`, stop approving and tell the technical owner, with the number it gives.

## Tell the technical owner when

- the audit chain doesn't verify
- `not_an_agent_tool` appears more than once in a day
- an approval appears that nobody remembers making
- the agent's proposals are often rejected, which means that its playbook or model needs a review
