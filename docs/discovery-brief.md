# Discovery brief: operations exception approval

The customer and everything about it are invented. No real company, person or shipment was used.

## Customer

Northwind Freight is a fictional mid-size logistics company. Its operations team handles shipment exceptions: crushed cartons, addresses that don't exist, parcels held at customs.

| Person | Job | Role in Gatekeeper |
|---|---|---|
| Support agent | Answers "what is happening with my shipment?" | `viewer` |
| Operations coordinator | Works out how to fix an exception | `operator` |
| Shift lead | Signs off anything that costs money | `approver` |

## The repetitive pain

For each exception, a coordinator picks a fix, such as a refund or a reshipment, and asks a shift lead for a yes in chat. This repeats all day and goes wrong in the same ways:

- The approval lives in a chat thread, so nobody can show later who agreed to what.
- On a busy shift, the person who asked sometimes goes ahead without an answer.
- Two leads answer the same request, and the fix is carried out twice.

The team wants an AI assistant to look up exceptions and draft fixes. It won't allow one that can also approve them.

## What success means

These are pass-or-fail rules, not estimates:

| Rule | How it is checked |
|---|---|
| Every executed change was approved by someone other than its proposer | Automated tests |
| Every proposal, decision and refused call by an identified user is in the audit log | Automated tests |
| A decision takes effect at most once | Automated tests |
| An edited, deleted or cut-short audit log is reported, with the first bad position | Automated tests |

Time saved is not claimed. It would need a measured baseline from a real team.

## In scope

- Six tools: list and read exceptions, read and verify the audit log, propose an action, decide an approval
- Three roles, with token scopes as a second check
- One pending proposal per exception, and one approver per proposal

## Out of scope

- Carrying out the fix, such as paying a refund or booking a reshipment. "Resolved" records the decision only.
- Creating exceptions, notifications, a user interface, and approval by several people
- Spending limits, such as a second approver above a certain amount
- Real customer data
