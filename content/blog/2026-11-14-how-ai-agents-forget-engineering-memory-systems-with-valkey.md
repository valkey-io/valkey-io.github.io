+++
title = "How AI Agents Forget: Engineering Memory Systems with Valkey"
date = 2026-12-16
draft = true
description = "An AI agent can remember an instruction in one turn and contradict it in the next. Building reliable memory requires retrieval, policy, provenance, and deliberate forgetting, not simply more conversation history."
authors = ["sanika6969"]

[taxonomies]
blog_type = ["Technical Deep Dive"]

[extra]
featured = false
featured_image = "/assets/media/featured/random-01.webp"
+++

Consider an illustrative incident scenario.

An operator tells an incident-response agent, "Do not restart the primary database." Five minutes later, the agent suggests restarting it.

The model has not suddenly lost a capability. In this example, the instruction was not available to the agent on its next turn.

I used this scenario to open my talk at ValkeyConf 2026 in Prague. [Watch the talk](https://youtu.be/b4RHvlo2D6Q?si=qqTJ23-2CkpvG6FI).

My argument was straightforward: **continuity is a state management problem, not a prompt feature.**

A longer transcript cannot determine which facts are trustworthy, which actions failed, or when instructions stop applying.

A memory system must make those decisions explicitly.

## Context is working memory, not the memory system

The model's context window holds the system prompt, recent turns, tool outputs, and any retrieved memories for a single inference. It is bounded and reconstructed on later calls.

Durable memory lives outside that window, where an agent can address, update, retrieve, and retire it.

I use four memory categories, following the cognitive architecture described in [Cognitive Architectures for Language Agents (CoALA)](https://arxiv.org/abs/2309.02427) by Sumers et al. CoALA distinguishes working memory from three forms of long-term memory: episodic, semantic, and procedural memory.

Each serves a different purpose and needs different retention, update, and retrieval rules.

All four diagrams in this article are original work created by me for this talk. They do not contain confidential or non-public information.

![Agent memory taxonomy](/assets/media/pictures/agent-memory-taxonomy.svg)

**Working memory** holds the active plan, scratch state, and locks. It usually lives for seconds to hours.

**Episodic memory** records what happened, including tool calls, outcomes, and decisions. It can remain useful for hours to weeks.

**Semantic memory** captures facts, entities, and user preferences. These can last for days or longer, until corrected or retired.

**Procedural memory** holds policies, workflows, and learned rules. It should be versioned rather than silently overwritten.

The distinction changes what the agent should remember. A failed deployment is an event. "Do not restart the primary database" is a live constraint. An operating procedure is a different, versioned kind of memory.

## Separate memory policy from the Valkey memory plane

Storage answers where a memory lives. The **memory control plane** answers whether to write it, how to represent it, when to retrieve it, and when to forget it.

Without that policy, even a fast store can become a source of stale context.

The **Valkey memory plane** supplies composable data structures for these decisions:

- **Hashes and Valkey JSON** hold compact working state and structured facts. JSON support comes from the [Valkey JSON module](https://valkey.io/topics/valkey-json/).
- **Streams** preserve ordered events and evidence for replay and audit, rather than forcing everything into a transcript.
- **Valkey Search** finds candidate memories using vector similarity and structured filters. Its [query syntax](https://valkey.io/topics/search-query/) supports filtered vector retrieval.
- **Sorted Sets** can hold recency, priority, or top results ordering maintained by the application.
- **Time to live (TTL)** and [`EXPIRE`](https://valkey.io/commands/expire/) give short-lived state a defined lifetime.

These are building blocks, not an automatic policy. Vector search is one retrieval mechanism, not the architecture.

![Valkey agent memory architecture](/assets/media/pictures/valkey-agent-memory-architecture.svg)

### Representing incident memories in Valkey

Consider the three memories needed during an incident handoff: the failed rollback, the active no-restart constraint, and the current connection-storm hypothesis.

The identifiers, timestamps, version numbers, and confidence values in the following examples are illustrative. They demonstrate possible record representations rather than measured production data.

Each has different storage and update requirements.

**1. Failed rollback: Valkey Streams**

The failed rollback can be recorded as an event in an incident-specific Stream. The event captures the attempted action, target version, timestamp, outcome, and evidence reference.

For example, an event could contain:

```text
incident_id: 8421
event_type: rollback_failed
target_version: v218
outcome: failed
timestamp: 2026-12-16T14:05:00Z
```

This preserves the sequence of attempted actions for subsequent investigation and audit. New events can be appended without overwriting the history of previous attempts.

**2. Active constraint: Valkey Hashes**

The no-restart instruction can be stored in an incident-scoped Hash containing the constraint identifier, target resource, prohibited action, source, creation time, and expiry.

For example:

```text
incident:8421:constraint:no-restart

constraint_id: no-restart-primary
resource: primary-database
prohibited_action: restart
source: operator
incident_id: 8421
status: active
```

The control plane can retrieve active constraints without searching through the entire conversation history.

The constraint's expiry should be tied to the incident lifecycle. When the incident closes, the control plane should explicitly retire the constraint. TTL provides a fallback for cleanup, not a substitute for that lifecycle transition.

**3. Current hypothesis: Versioned records**

The current connection-storm hypothesis can be stored as a versioned record containing the hypothesis, observation timestamp, confidence, and supporting evidence.

For example:

```text
incident_id: 8421
hypothesis_version: 3
hypothesis: connection storm after deployment
confidence: 0.82
evidence_ref: stream-event-8421-14
status: current
```

Version checks prevent delayed or concurrent writes from silently replacing newer state. An incoming update should only replace the current hypothesis if its version is valid and it passes the control plane's update policy.

Versioning here is implemented at the application level. Valkey stores the records, while the control plane validates version changes and prevents stale updates from replacing newer state.

Together, these structures preserve event history, active constraints, and the latest working understanding of the incident.

## Put retrieval and write back on the agent's hot path

The architecture from my talk follows one rule: **read before reasoning; write after acting**.

Before an inference, the orchestrator resolves identity and scope, asks the control plane for relevant memories, and injects selected context into the language model.

The model then reasons, invokes tools when needed, and receives their results. After the action, the control plane extracts possible new memories, validates and deduplicates them, classifies their retention, and writes or expires them in Valkey.

Not every message belongs in long-term memory. A temporary tool result may need a short TTL. A confirmed constraint needs an owner, provenance, and an expiry rule.

The write path is therefore **turn, extract, deduplicate, classify, and write**, not "save every sentence."

Retrieval is equally selective. In the reference pipeline, identity, tenant, user, and task scope determine which memories are eligible. Search retrieves candidates from that eligible set, ranks them, and fits the best results into a context budget.

![Agent memory retrieval pipeline](/assets/media/pictures/agent-memory-retrieval-pipeline.svg)

### Authorization before relevance ranking

Authorization and relevance ranking are separate responsibilities.

**Stage 1: Authorization and eligibility**

Before ranking, the control plane resolves the agent's identity and checks tenant, user, incident, and task scope.

It filters out records that the agent is not permitted to access, along with expired, invalid, or superseded memories.

These checks are mandatory. A memory that the agent is not authorized to access must never enter the ranking stage, regardless of its relevance.

**Stage 2: Relevance ranking**

Only eligible memories proceed to ranking.

The talk expressed ranking conceptually as:

**score(memory) = α × similarity + β × recency + γ × importance + δ × scope**

The coefficients describe a policy, not measured or universal weights.

Here, scope represents task relevance within the already authorized set, not permission to access a record.

This separation ensures that retrieval optimizes relevance without weakening authorization boundaries. A strong similarity score can never override an access-control decision.

Freshness and validity checks can also reject expired or superseded facts before they reach the model.

## Incident #8421: hand off the state, not forty turns

Consider the illustrative incident scenario from my presentation.

At **14:02**, checkout p99 latency exceeds two seconds.

At **14:05**, a rollback to **v218 fails**.

At **14:09**, the team records a constraint: **do not restart the primary database**.

At **14:14**, the working hypothesis becomes a connection storm after deployment.

At **14:23**, a site reliability engineer (SRE) joins the handoff and asks, "What should we try next?"

![Incident 8421 memory handoff](/assets/media/pictures/incident-8421-memory-handoff.svg)

The useful response starts from three incident-scoped memories: the failed rollback, the no-restart constraint, and the current hypothesis.

The failed rollback is retrieved from the incident event history. The active constraint is retrieved from its incident-scoped record. The current hypothesis is retrieved from its versioned record.

The system does not need to replay a forty-turn transcript or ask the new engineer to repeat what the team already tried.

The system preserves evidence for the next decision while excluding unrelated conversation. That is the difference between starting over and picking up where the team left off.

### Retrieving a constraint is not the same as enforcing it

There is an important distinction between giving an agent a constraint and ensuring that the constraint is respected.

Retrieving "Do not restart the primary database" into the model's context helps guide its reasoning. It does not guarantee that the model will follow the instruction.

The enforcement belongs in the orchestration layer.

Before executing a restart operation, the tool gateway checks the active incident constraints in Valkey.

The flow looks like this:

1. The agent proposes a restart operation.
2. The orchestrator identifies the incident and target resource.
3. The policy layer retrieves the active constraints for that incident.
4. The tool gateway checks whether the proposed operation violates any active constraint.
5. If the restart is prohibited, execution is rejected and the decision is recorded for auditability.

The model can suggest an action, but it cannot override the enforcement layer.

This is why durable memory and action authorization must remain separate responsibilities. Memory provides the state needed to make a decision; the execution layer ensures that prohibited actions cannot proceed.

The constraint check must happen at the tool boundary, immediately before execution, rather than relying only on instructions injected into the model's context.

## Correct memory needs evidence and a way to forget

The memory record in my talk included an identifier, kind, content, source, observation time, confidence, scope, expiry rule, and version or supersession link.

Those fields answer: Who said this? When? For which incident? Is it still true? What replaced it?

**Correction must be a first-class write path.**

Expiry, supersession, and scope are correctness controls, not just storage cleanup. Temporary tool outputs expire. A corrected hypothesis supersedes an older one. An incident-scoped constraint stops influencing unrelated incidents.

Designing these rules also exposes failure modes that can otherwise hide in plausible model output:

- **Stale facts:** Old preferences or assumptions win unless timestamps, TTLs, and supersession are enforced.
- **Memory poisoning:** Untrusted tool output becomes future authority unless provenance, confidence, and write gates exist.
- **Cross-tenant leakage:** A relevant memory reaches the wrong user unless namespaces, access control lists, and retrieval filters enforce scope.
- **Concurrent writes:** Parallel agents overwrite newer state unless versions, compare-and-update checks, and an event log protect ordering.
- **Unbounded growth:** Retaining everything requires retention budgets and compaction rules.

Observability should cover memory, not only the language model. My talk suggested tracking **retrieval usefulness, stale retrieval, write amplification, correction rate, and memory latency**.

A bad answer should be traceable through the query, authorization decision, retrieved candidates, ranking, injected context, constraint checks, and final decision.

## What I would design before shipping

I would start with five rules: separate working from long-term memory, retrieve selectively, make forgetting intentional, store provenance alongside facts, and observe reads, writes, misses, and corrections.

Then test a handoff like Incident #8421. Can the agent recover the failed action, respect the live constraint, and avoid reviving a superseded hypothesis?

An agent does not need perfect recall. It needs the **right memory, at the right time**, with enough evidence to know when that memory should no longer be trusted.

If you are building one, begin by defining the memory policy. Then map each requirement to the appropriate [Valkey data structure](https://valkey.io/topics/data-types/) and test the complete read, act, and write loop.