+++
title = "When Stale Workers Overwrite Progress: Checkpoint Fencing with Valkey"
date = 2026-11-03
description = "Testing how Valkey Functions fence stale serverless workers after takeovers, retries, and reconnects, and which acknowledged checkpoints survive recovery."
authors = ["aditigupta", "shuvajyotikar"]
[taxonomies]
blog_type = ["Technical Deep Dive"]
[extra]
featured = false
featured_image = "/assets/media/featured/random-01.webp"
+++

Testing stale-worker fencing and recovery in Valkey-backed agent workflows.

Worker A starts an agent task, records checkpoint version 12, and calls an external tool. Its lease then expires. A coordinator transfers ownership to worker B, which advances the task. Minutes later, A resumes with version 12 still in memory and tries to publish its result.

Serverless workers are especially exposed to this pattern: request deadlines, frozen instances, retries, asynchronous tool calls, and rapid scale-out can separate a worker's lifetime from the lifetime of its lease. A reconnect burst can bring several delayed workers back at once, but reconnecting successfully does not make their state authoritative.

The protocol is not specific to artificial intelligence (AI); it applies to any leased workflow runner. Agent systems make the failure especially visible because model inference and external tool calls can outlive the serverless invocation that initiated them.

That write can reach Valkey even though A no longer owns the task. Command success is therefore the wrong correctness test. The real question is whether the write is still a valid workflow transition, and whether an accepted transition survives the recovery contract the application claims to provide.

This investigation contributes a testable checkpoint-transition contract for Valkey-backed workflows, an atomic owner-epoch-and-version protocol, and a reproducible method for verifying stale-worker rejection and recovery of acknowledged progress.

[Valkey's agent-memory guidance](https://valkey.io/blog/ai-agent-memory-with-valkey-and-mem0/) covers the broader landscape. This post tests a narrower question: how do we prove that a distributed worker's checkpoint update is still authoritative?

## A successful command can still corrupt workflow state

Begin with the implementation that does not fence anything.

Worker B takes ownership at epoch 43 and publishes version 13 with checkpoint reference B. Worker A later submits the transition it prepared at epoch 42/version 12. An unconditional publication accepts A's command and writes version 13 with checkpoint reference A.

The command succeeds. The workflow state is wrong.

In the final batch, this sequence was reproduced in 30/30 measured runs. The raw response was OK, the stored version remained 13, and the authoritative reference changed from B's payload to A's stale payload.

One representative measured trace makes the difference between command health and workflow correctness visible:

| Trace step | Valkey response | Client-observed command duration | Stored state after the command |
| --- | --- | --- | --- |
| B publishes the current checkpoint | OK | 0.446 ms | owner B, epoch 43, version 13, reference B |
| Stale A publishes through the blind variant | OK | 0.444 ms | owner B, epoch 43, version 13, reference A |

The server-level evidence is the response and command duration. The final Hash audit is what reveals that a successful request installed the wrong workflow state.

This negative control matters because a test suite containing only the guarded Function can show that the implementation works, but not why both guards are necessary.

## Ownership fencing and checkpoint versions answer different questions

Each workflow hash contains:

- owner: the worker expected to publish;
- epoch: a fencing generation incremented during takeover;
- version: the accepted checkpoint sequence;
- transition_id: the latest logical transition identifier;
- checkpoint_ref: an immutable content-addressed payload reference.

The owner and epoch establish an ownership precondition. The version establishes a checkpoint-ordering precondition.

A version check alone rejects a late write only after another transition has advanced the version. Immediately after takeover, version 12 may still be current, so stale worker A can pass a version-only comparison.

An owner-and-epoch check alone rejects former owners, but two operations from worker B can both carry owner B and epoch 43. Without a version comparison, both can succeed and the second can overwrite the first.

The central claim tested here is that ownership fencing and version sequencing are independent checks. This workflow requires both.

The expected_owner value is a consistency assertion, not authenticated caller identity. A hostile caller could claim another owner unless the application binds worker identity to credentials or an unforgeable capability. This experiment makes no authentication claim.

## The complete transition contract

Valkey Functions execute the read-check-write sequence atomically on the server handling the key. The experiment uses one takeover Function and four checkpoint variants.

The complete checkpoint Function receives the same fields as every negative control:

```text
advance_checkpoint(expected_owner, expected_epoch, expected_version,
                   transition_id, checkpoint_ref)
```

Its admission order is:

```text
reject malformed transition metadata

if stored epoch != expected_epoch:
  return STALE_EPOCH

if stored owner != expected_owner:
  return OWNER_MISMATCH

if latest transition_id == submitted transition_id
   and stored version == expected_version + 1:
  if stored checkpoint_ref != submitted checkpoint_ref:
    return TRANSITION_PAYLOAD_CONFLICT
  return ALREADY_APPLIED

if stored version != expected_version:
  return VERSION_CONFLICT

set version = expected_version + 1
set transition_id and checkpoint_ref
return OK
```

Retries must preserve the original expected_version, transition_id, and checkpoint_ref. While the owner and epoch remain current and the transition is still the latest saved transition, an identical retry returns ALREADY_APPLIED. A retry with the same ID and original expected version but a different payload reference returns TRANSITION_PAYLOAD_CONFLICT. Reusing the ID with an updated expected version can bypass this replay check, so callers must assign a new ID to each new logical transition.

This guarantee covers only the latest saved transition ID. Detecting an older retry after a newer transition replaces it requires a retained journal or another authoritative reconciliation record.

The surrounding coordinator or another durable authority must prevent fencing-epoch reuse and rollback. The Function compares the submitted epoch with the stored value; it cannot independently detect that the stored ownership record itself has regressed. If recovery exposes an older record, checkpoint admission must stop until the authoritative coordinator restores safe ownership.

## Four variants isolate the two guards

All four variants use:

- the same workflow Hash fields;
- the same five submitted arguments;
- the same atomic Valkey Function boundary;
- the same initial owner, epoch, and version;
- the same accepted mutation: version = expected_version + 1.

Only their admission checks differ.

| Variant | Owner and epoch check | Version check | Experimental purpose |
| --- | --- | --- | --- |
| Blind write | No | No | Establish the successful-but-invalid baseline |
| Version-only | No | Yes | Isolate optimistic concurrency |
| Owner + epoch only | Yes | No | Isolate stale-owner fencing |
| Owner + epoch + version | Yes | Yes | Validate the complete contract |

No throughput or failover comparison is made for the incomplete variants. They exist only as correctness controls.

## Three controlled scenarios distinguish the mechanisms

The harness runs every scenario against every variant.

Scenario A: stale A after B commits. B has already advanced version 12 to 13. A then submits its epoch-42/version-12 transition. This shows the unconditional overwrite and confirms that a version comparison can reject this particular late ordering.

Scenario B: stale A before B commits. Ownership is now B/epoch 43, but the checkpoint is still version 12. A submits its epoch-42 transition before B advances. This is the case that proves version-only checking is insufficient.

Scenario C: competing writes from the current owner. Two operations from B carry owner B, epoch 43, and expected version 12, but publish different transitions. This is the case that proves owner-and-epoch checking alone is insufficient.

The harness records evidence at three levels:

Server execution: submitted fields, raw Valkey response or error, and command duration.

Application correctness: final owner, epoch, version, transition ID, checkpoint reference, and reference resolution.

Recoverability: the same contract state and payload reference after the injected primary loss.

A passing negative-control cell means that the expected unsafe behavior was reproduced. It does not mean that the incomplete variant is safe.

## Reproducible method

Aditi Gupta and Shuva Jyoti Kar jointly designed the protocol and harness. Shuva Jyoti Kar ran the final batch on macOS-26.3.1-arm64-arm-64bit-Mach-O on 2026-11-03.

After five discarded warm-ups, 30 measured trials each started from clean Compose containers and volumes. On the same-host primary-replica topology, every trial ran 12 contrast cells, six complete-protocol checks, 10,000 independent task-key transitions, and 100 auditable transitions before primary loss. The lab did not exercise Valkey Cluster, resharding, or cross-key atomicity.

The version-pinned implementation is available in the [companion repository](https://github.com/shuvajyotikar13/valkey-checkpoint-experiment). The final environment files, raw command transcripts, per-run results, and aggregate are retained in the [evidence archive](https://github.com/shuvajyotikar13/valkey-checkpoint-experiment/releases/tag/checkpoint-fencing-evidence-2026-11-03). The archive omits the local payload objects; rerun the harness to regenerate them.

| Environment field | Recorded value |
| --- | --- |
| Valkey version | [9.1.3](https://github.com/valkey-io/valkey/releases/tag/9.1.3) |
| Container image identity | `valkey/valkey@sha256:bf09d58e96d6b4524a15396b65b242bbe18beebbcc15a04d8ee75ddac62fae0b` |
| Valkey topology | One primary and one replica on the same host |
| Function SHA-256 | 116c27a9156e65b155ad68fa30a97671c86be45addab719ce62171e1e1db9ecd |
| Compose SHA-256 | eb22c0ada4ad3b08f2b8fe98d97ffb070879b6f905d1c64253af1ff8e8f34550 |
| Host and runtime | macOS-26.3.1-arm64-arm-64bit-Mach-O |
| Python/runtime version | 3.14.3 (main, Feb  3 2026, 15:32:20) [Clang 17.0.0 (clang-1700.6.4.2)] |
| Persistence configuration | appendfsync=everysec; appendonly=yes; save= |
| Payload backend in the harness | Local content-addressed filesystem test double |
| Warm-ups / measured clean starts | 5 / 30 |
| Scenario-C contenders | 2 |
| Progress transitions per run | 10000 |
| Failover transitions per run | 100 |

The aggregator emits publication text only when every run is present, classifications match, digests remain constant, and all measured runs pass.

## Observed protocol contrast

| Variant | A: stale A after B commits | B: stale A before B commits | C: competing current-owner writers |
| --- | --- | --- | --- |
| Blind write | 30/30 expected violations: OK; stale A replaced B while version remained 13 | 30/30 expected violations: stale A was admitted after takeover | 30/30 expected violations: both writes returned OK; last write won at version 13 |
| Version-only | 30/30 protected: stale A received VERSION_CONFLICT | 30/30 expected violations: stale A won while version 12 was still current | 30/30 protected: one write succeeded; the other received VERSION_CONFLICT |
| Owner + epoch only | 30/30 protected: stale A received STALE_EPOCH | 30/30 protected: stale A received STALE_EPOCH | 30/30 expected violations: both writes returned OK; last write won at version 13 |
| Owner + epoch + version | 30/30 protected: stale A received STALE_EPOCH | 30/30 protected: stale A received STALE_EPOCH | 30/30 protected: one write succeeded; the other received VERSION_CONFLICT |

Five cells are expected violations: all three blind-write cells, scenario B for version-only, and scenario C for owner-and-epoch only. Those violations must appear consistently for the controls to be considered valid.

## Complete-protocol checks

| Check | Required observation | Final batch |
| --- | --- | --- |
| Wrong owner at current epoch | OWNER_MISMATCH; owner B/epoch 43/version 12 unchanged | 30/30 |
| Identical replay after a lost response | Two physical attempts, one logical commit; ALREADY_APPLIED | 30/30 |
| Same transition ID and original expected version, different payload reference | TRANSITION_PAYLOAD_CONFLICT; original reference retained | 30/30 |
| Payload stored but metadata rejected | Orphan detected and cleaned; no accepted missing reference | 30/30 |
| Valid checkpoint progress | Every accepted state passes owner, epoch, version, ID, and reference audit | 300,000/300,000 |
| Primary loss after WAIT | Every acknowledged contract state and payload reference survives promotion | 3,000/3,000 across 30 primary-loss events |

## Throughput and recovery of the complete protocol

The timed phase measures only transitions that pass the application contract. Rejected stale writes, version conflicts, replays, and negative-control operations are not counted as progress.

The valid-transition rate divides audit-validated commits by the worker interval from barrier release until all workers finish; setup and the later state audit are excluded. FCALL duration is client-observed on an already-connected socket, from command send through decoding the complete reply, so connection establishment is excluded. Promotion time starts immediately before the harness invokes SIGKILL on the primary and ends when the promoted replica reports the primary role. Accepted-state audit time begins after the Function library is confirmed present and ends after every accepted Hash and local payload reference has been checked.

Each distribution reports the median, interquartile range (IQR), and full observed range across the 30 measured runs.

| Metric across measured runs | Result |
| --- | --- |
| Valid-transition rate | median 20,186.1 transitions/s; IQR 19,250.5–20,577.1; range 12,753.4–21,003.3 |
| Per-run FCALL p99 | median 1.494 ms; IQR 1.453–1.889; range 1.384–5.947 |
| Replica promotion time | median 261.6 ms; IQR 250.3–280.4; range 159.7–523.3 |
| Accepted-state audit time | median 41.7 ms; IQR 38.1–43.0; range 36.4–96.0 |
| Payload references resolved after promotion | 3,000/3,000 |

FCALL and WAIT use the same Transmission Control Protocol (TCP) connection. WAIT 1 1000 records that one replica acknowledged the preceding writes on that connection; it does not make Valkey strongly consistent or guarantee survival under every possible failure. The experiment therefore audits every acknowledged owner, epoch, version, transition ID, and payload reference after promotion.

Publication summary: Across 30 independent clean-start runs after 5 warm-ups, all 18 checks matched their expected outcomes in 30/30 runs. The five expected violations in the incomplete variants were reproduced in 30/30 runs. The complete protocol protected all three contrast scenarios in 30/30 runs, and 3,000/3,000 acknowledged transitions survived 30 primary-loss events with every payload reference resolving.

## Keep external effects outside the atomicity claim

The production contract assumes that the checkpoint payload lives outside Valkey in an immutable, content-addressed object store. In the harness, a local content-addressed filesystem directory is the test double for that store. It validates reference publication, replay binding, orphan detection, and checksum resolution inside the lab; it does not test an external store's availability or durability. No Valkey Function atomically commits Valkey and an external payload store.

An object written before a rejected metadata transition is an orphan, not an accepted checkpoint. Cleanup must wait until the application knows that no authoritative request can still publish that reference.

An external tool call is another independent boundary. If a worker provisions a resource before losing ownership, rejecting its checkpoint does not undo the side effect. The tool operation still needs its own idempotency key, status query, or reconciliation record.

## What these results do and do not show

These same-host development measurements describe one primary and one replica, not universal Valkey performance limits. They do not cover clustered keys, resharding, multi-primary operation, cross-key transactions, or restored redundancy after promotion.

The owner check enforces workflow consistency, not cryptographic caller identity; malicious identity claims remain out of scope. The experiment also does not benchmark connection storms, connection pools, or backoff. Its narrower serverless result is that a reconnecting worker must re-prove its owner, epoch, and version.

The failover evidence covers primary loss, replica promotion, accepted-state audit, and one successful post-promotion transition. Thirty clean-start runs with no unexpected result support only “no violations observed”; they neither prove impossibility nor establish a stable failover-tail percentile.

## Practical takeaways

Do not equate command success with workflow correctness. The blind-write control can return OK while installing a stale payload.

Keep ownership fencing and checkpoint sequencing separate. Owner plus epoch excludes former owners; version comparison serializes current-owner transitions.

Keep retry arguments stable. Preserve the original expected version, transition ID, and payload reference across retries. Use a new ID for each new logical transition.

Audit acknowledged state after the failure you claim to tolerate. An acknowledgment policy is an input to the recovery contract, not proof of survival.

Treat external side effects as separate transactions. Checkpoint fencing cannot undo an already-executed tool action.

Valkey Functions provide the atomic building block for this protocol. The stronger result comes from the experiment around that Function: reproduce the failure without each guard, verify the complete contract, and then count only the acknowledged transitions that remain correct after recovery.

Run the companion harness against your own checkpoint contract before treating successful commands as durable workflow progress.
