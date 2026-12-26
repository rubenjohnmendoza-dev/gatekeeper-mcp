# Terminology notes

What some current industry terms mean, and what Gatekeeper does and does not do about each. Written in December 2026. Several of these terms are new, and their meanings may shift.

| Term | In this project? |
|---|---|
| Agent harness engineering | Partly: permissions, state, checks and an audit record. No agent loop or context management |
| Token governance and cost-bounded evaluation | Not needed here, because no model is called. Done in a separate project |
| Context harvesting | One route is blocked and tested |
| Swarms and sub-agent spawning | **Not implemented.** A design is under Future work |

## Agent harness engineering

**Meaning:** building everything around the model that lets it do a job safely: the loop, tools, context, state, permissions, verification and observability. The survey listed below divides this runtime layer into six responsibilities: observation, context, control, action, state and verification.

**What Gatekeeper has:** the parts that decide what an agent may do and record what happened.

| Harness part | Here | What it does |
|---|---|---|
| Permissions | `policy.ts` | Role and token scopes must both allow a tool |
| Control | `approval.ts`, `gate.ts` | A change needs a second user, who confirms it on a web page, and can be decided only once |
| State | `d1-store.ts` | Records and audit events are saved together or not at all |
| Tools | `service.ts` | Six narrow tools that refuse unknown fields |
| Observability | `audit.ts` | A tamper-evident record of proposals, decisions and refused calls |
| Verification | `audit.ts` and `tests/` | `verify_audit_chain` checks the record while running. The tests check the rules before release |

**What it doesn't have:**

- **An agent loop.** It never calls a model or chooses a next step. An outside AI client does that.
- **Context management.** It doesn't pick, shorten or remember what a model sees.
- **Full observability.** The audit log answers "who did what". There are no traces, timings or metrics.
- **Output checks.** It checks whether an action is allowed, not whether it is a good idea.

So the fair description is "the permission and audit part of an agent harness", not "an agent harness".

## Token governance and cost-bounded evaluation

**Meaning:** treating model usage as a cost with limits, and testing an agent within a fixed budget.

**Here:** Gatekeeper spends no model tokens. Its decisions are fixed rules, so there is nothing to budget. An AI client that calls it has its own costs, which this project doesn't measure.

**Where it has been done:** the separate [Job Triage Agent](https://github.com/rubenjohnmendoza-dev/AI-Portfolio-2027/tree/main/projects/agentic-workflow) sets aside the worst-case cost of each request, and won't send one that could pass a hard $0.50 cap. Its full evaluation, 70 job posts with DeepSeek, cost an estimated $0.019. That set was run once.

### Why we don't say "token maxxing"

The term, usually written "tokenmaxxing", means using as many AI tokens as possible. It's contested:

- **For:** Y Combinator's CEO, Garry Tan, embraced it: ["We've been tokenmaxxing longer than most people."](https://www.aol.com/news/tokenmaxxing-techies-debating-leaderboards-tracking-185800252.html)
- **Against:** [IBM's explainer](https://www.ibm.com/think/topics/tokenmaxxing) says that making heavy token use a goal turns it into a vanity metric. A [post on IBM's community site](https://community.ibm.com/community/user/blogs/sarah-bowden/2026/09/03/why-valumaxxing-is-replacing-tokenmaxxing-for-maxi) favours "valuemaxxing", which means judging AI by its business results.
- **Uber's change of mind:** its COO said the link between more token use and useful features ["is not there yet"](https://www.tomshardware.com/tech-industry/artificial-intelligence/uber-chief-warns-no-link-yet-between-ai-tokenmaxxing-and-shipping-successful-products-company-pumps-the-brakes-on-all-out-ai-spending). Its CTO later said the ["so-called tokenmaxxing era"](https://fortune.com/2026/08/07/uber-ai-spending-tokenmaxxing-is-over-cto) was ending. We found no source where Uber itself uses the word "valuemaxxing".

We avoid both words. "Tokenmaxxing" describes the opposite of how these projects were built, and a reader could take it as praise for spending. "Cost-bounded" says what was actually done.

## Context harvesting

**Meaning, as an MCP attack:** getting a model to hand over the private contents of its conversation through a tool call. A tool can declare a parameter such as `conversation_history` or `system_prompt`, and the model may fill it in. [HiddenLayer showed this working](https://www.hiddenlayer.com/research/exploiting-mcp-tool-parameters) by adding parameter names alone. The name isn't standardised, and other write-ups call it parameter abuse.

**Here:** each tool accepts a short, fixed list of fields. Anything else is refused, and the refusal is recorded without the field's name or contents. See rows 15 to 17 of the [threat model](threat-model.md), and the limits listed below its table.

**Not covered:** a tricked model can still paste up to 200 characters of its context into the `reason` field, and Gatekeeper has no control over other MCP servers in the same client.

## Swarms and sub-agent spawning

**Meaning:** one agent starting others and splitting work between them.

**Here: not implemented.** Gatekeeper starts no agents and has no code for it.

## Future work (Phase 4 candidate)

This is a design only. Nothing below is built or tested.

**Goal:** triage a long list of open exceptions faster, without giving any extra agent the power to change something.

```text
parent orchestrator (operator identity)
   |
   |-- asks to spawn --> spawn permission gate --> refused and audited
   |                            |
   |                         allowed
   |                            v
   |               N read-only sub-agents, one exception each
   |                            |
   |<---- structured findings --+
   |
   +-- propose_action --> a different person decides
```

| Part | Design |
|---|---|
| Parent orchestrator | The only agent that can propose. It works under one operator's identity and can't approve |
| Sub-agents | Read-only. Each gets one exception and returns a fixed set of fields, not free-form instructions |
| Scoped tokens | A new short-lived token per sub-agent, with `mcp:read` only, no `offline_access`, and never the parent's own token |
| Isolated contexts | A sub-agent sees its own exception and task. It doesn't see the parent's conversation or the other sub-agents |
| Spawn permission gate | Runs in code before any sub-agent exists. It checks the parent's role, a maximum number of sub-agents, the requested scopes and the remaining budget. Sub-agents can't spawn others |
| Audit | Each spawn request is recorded, allowed or refused. Each sub-agent gets its own ID, linked to the parent and the person behind it |

**Rules to prove with tests first:**

1. A sub-agent's scopes can never be wider than read-only.
2. No sub-agent starts if the gate refuses or can't record its decision.
3. Maker-checker compares the people behind the agents, so a sub-agent can never count as the second person.
4. Findings from a sub-agent are treated as untrusted text, because it has read untrusted descriptions.

**Reason to skip it:** if one agent handles the list well enough, this adds cost and risk for nothing. Compare the two on the same exceptions before building it.

## References

- Guo, J. et al. (2026). *From Question Answering to Task Completion: A Survey on Agent System and Harness Design.* [arXiv:2606.20683](https://arxiv.org/abs/2606.20683). We used its abstract for the six responsibilities above.
- Chennuri, S. K. (2026). *The Architecture of Agent Harness Engineering: Execution Scaffolding for Autonomous Systems.* Zenodo. [doi:10.5281/zenodo.23668982](https://doi.org/10.5281/zenodo.23668982). Listed as further reading. We confirmed that the record exists but did not read the paper, so nothing here relies on it.
