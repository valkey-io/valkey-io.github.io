+++
title = "Recovery headroom under sustained writes in Valkey"
date = 2026-10-31
description = "A cluster can serve writes while losing the capacity needed to recover. Use replication, migration, memory, and failover checks to find that limit."
authors = ["aditigupta", "shuvajyotikar"]

[taxonomies]
blog_type = ["Technical Deep Dive"]

[extra]
featured = false
+++

## When a healthy cluster becomes harder to recover

Consider a CDC pipeline sustaining its expected write rate. Application p99 remains inside its normal band, and no node is unavailable. Yet the primary replication offset is advancing faster than the replica's acknowledged offset.

This is not an outage. It is the loss of the margin needed to survive the next interruption.

Peak-throughput tests ask how fast a cluster can run while healthy. The more useful production question is:

> **How much workload can a Valkey cluster sustain while it is serving, replicating, migrating, and recovering?**

We call the difference between those limits **recovery headroom**. To study it, we built the open source [Valkey Resilience Lab](https://github.com/shuvajyotikar13/valkey-resilience-lab/tree/cd906d931a11602c713f8228a85270a13b1e2232): hold offered load steady, inject one operational event, verify which mechanism actually occurred, and measure when application behavior and redundancy become stable again.

## Experimental setup

We used Valkey 9.1.2 in a six-node Docker development topology with three primaries and one replica per primary. The fault scenarios and their matching baseline used an open-loop generator and a workload of 95% updates and 5% deletes. An earlier baseline also included inserts; it encountered eviction pressure and is retained separately, not treated as a repeat of the matching baseline. The original traces are individual development runs, not repeated performance benchmarks.

The lab link points to the author-confirmed source snapshot corresponding to the September 19–20 experiments. That snapshot was committed after the runs, and the original local Git revision was not captured in the retained run metadata. The [evidence archive](https://github.com/shuvajyotikar13/valkey-resilience-lab/releases/tag/recovery-headroom-evidence-v1) retains the resolved configuration, server version and image digest, workload and server measurements, replication-link samples, event timelines and topology snapshots.

Before using the lab for capacity planning, establish your own workload envelope: compare offered and completed work, observe where queueing and tail latency grow, and choose a lower operating rate for repeated recovery tests. These development traces do not establish a queueing knee or a safe production write rate.

That evidence distinction matters: requesting a partial resynchronization, migration, or failover does not prove that Valkey followed the intended path. Counters, ownership, roles, and postconditions establish what actually happened.

## Finding 1: replication debt consumes the cheap-recovery window

[Valkey replication](https://valkey.io/topics/replication/) is asynchronous. A primary advances its replication offset as it produces the command stream; a replica acknowledges how far it has processed. For one replication history:

`offset gap = primary offset - replica processed offset`

The offset alone is insufficient because Valkey identifies history by replication ID and offset. After an interruption, `PSYNC` can use partial synchronization only if the primary still recognizes that history and retains the missing bytes. Otherwise, recovery becomes a full synchronization: create or stream a snapshot, buffer concurrent mutations, and send the remaining stream before the replica catches up.

Within a compatible replication history, two estimates turn backlog size into an operational deadline when the replication-stream rate is nonzero and reasonably stable:

`backlog coverage time ~= retained history / replication-stream bytes per second`

`remaining partial-sync margin ~= max(0, retained history - offset gap) / replication-stream bytes per second`

We intended to exercise both paths, but the retained September traces recorded a full synchronization in both replica interruption scenarios. In each case, the primary's `sync_full` and `sync_partial_err` counters increased by one, while `sync_partial_ok` did not increase. In the first run, even the short interruption with the original backlog did not recover through partial synchronization; in the second, we deliberately reduced the backlog before stopping the replica.

The result matters because a scenario label, an estimated coverage window, or a short stop interval is not proof of partial synchronization. Verify the counter deltas on the primary, the replica's link state, and whether the missing history is still available. These traces do not establish why partial synchronization was rejected or demonstrate a successful partial recovery.

It also explains why adding replicas is not free resilience. An empty replica first forces snapshot, network, and buffering work onto the primary. Replica creation should therefore be admitted like any other operational workload, while sufficient recovery headroom still exists.

## Finding 2: resharding competes with foreground traffic

Both resharding mechanisms move slot ownership while writes continue, but they create different work. The legacy path repeatedly marks slots importing or migrating and issues `MIGRATE` batches. [Atomic slot migration](https://valkey.io/topics/atomic-slot-migration/) uses a snapshot, streams concurrent mutations, then briefly pauses affected writes while ownership moves.

The matched development runs both requested 1,024 slots. In each run, slots 0–1023 moved from the source to the intended destination in the retained before-and-after topology view. Foreground traffic stayed near the offered rate during the atomic trace, while the legacy trace exhibited a throughput reduction, elevated tail latency, and a subsequent recovery burst. These individual runs illustrate the potential contention between migration and foreground work; they do not establish a general performance advantage.

A production migration check must also establish that all nodes agree on ownership, no slot remains importing or migrating, and the atomic job reports completion. The retained topology snapshots are from one observer and the migration logs show the requested operation; they do not independently establish all-node convergence. A zero CLI exit status is not sufficient.

## Finding 3: promotion is only the middle of failover

[Cluster failover](https://valkey.io/topics/cluster-spec/) is a timeline, not one timestamp:

- **T0:** the primary stops.
- **Td:** peers declare it failed.
- **T1:** the expected replica becomes primary and owns slots.
- **T2:** application rate, errors, and latency remain inside the recovery band.
- **T3:** redundancy and replication links are restored.

In the no-retry development trace, useful throughput collapsed during the interruption and sampled tail latency increased. After promotion, completions briefly overshot the offered rate before returning near the pre-fault band. The old primary was subsequently observed as a replica with its replication link up and no synchronization in progress. Similar ordering appears in the two retry traces. Measuring only T1 would have missed both the application recovery interval and the later return of redundancy.

Retries create additional work. One logical operation can produce several physical attempts, TCP dials, and topology refreshes. We compared a single attempt with no retries against two configurations allowing up to five total attempts, one immediate and one with jitter.

The jitter trace recorded fewer connection attempts and fewer completed-operation errors than the immediate-retry trace, but it also dropped more offered-load tokens. This is not an overall recovery advantage: failures among admitted operations and dropped work before admission describe different outcomes. The single load-generator process and one run per configuration cannot reproduce a fleet-wide reconnect surge or establish a preferred retry policy. A useful next experiment would preserve the same deadlines and attempt budget, use independent load-generator processes, and report repeated-trial ranges.

## Contributing pressure: memory is not one budget

`used_memory < maxmemory` does not prove that recovery work will fit. Dataset memory, allocator overhead, RSS, client and replication buffers, and fork copy-on-write describe different scopes.

During [`BGSAVE`](https://valkey.io/topics/persistence/), foreground writes continued and the save completed successfully. The `INFO persistence` field `rdb_last_cow_size` changed after the operation, recording COW memory associated with the completed RDB save. The live `current_cow_peak` samples remained zero; the sampling interval did not capture the short save in progress. The completed-save field is not a measurement of maximum process or container memory.

Reserve physical headroom for additional COW, buffer growth, allocator variation and a safety margin during the next recovery operation. Measure these at a consistent resource boundary to avoid double-counting; the archived trace does not establish a physical memory limit at which recovery remains safe.

## Practical takeaways: preserve room to recover

Use these checks to turn recovery headroom into everyday operating decisions:

1. **Set capacity from recovery tests.** Find the load at which the cluster can still recover from a replica interruption, migration, or failover within your application’s latency and error budgets. Keep normal traffic below that tested limit, and track offered, admitted, completed, failed, and dropped work separately.
2. **Monitor the partial-sync window.** Track each replica’s offset gap within its replication history, whether that gap is growing or closing, and the backlog’s remaining coverage in seconds. Size the backlog for credible interruptions and catch-up time, with a workload-specific margin. Investigate shrinking coverage before a disconnect forces full synchronization.
3. **Gate migration and replica creation on available resources.** Check the busiest source-target pair, replication debt, and physical memory before starting. Establish pause or abort thresholds for latency, errors, and growing offset gaps. Verify final slot ownership and replica health before declaring the operation complete.
4. **Budget physical memory beyond `maxmemory`.** Measure RSS, buffers, allocator overhead, and COW during sustained writes and synchronization. Reserve room for repeated recovery work; a stable dataset size does not establish that the next snapshot or full sync will fit.
5. **Measure failover through restored redundancy.** Record failure detection, promotion, application stabilization, and replica restoration separately. Close the incident only when application behavior, topology, replication links, and offset gaps remain stable over a defined observation window.
6. **Treat retries as additional load.** Bound attempts by an end-to-end deadline, and measure physical attempts, connection dials, and topology refreshes alongside logical operations. Test retry policies with multiple independent clients before assuming jitter will control a fleet-wide reconnect surge.

Start with one representative write workload and one injected event. Retain the configuration, timeline, metrics, and postconditions, then repeat the experiment to establish ranges you can use as operating thresholds. The development traces here identify mechanisms to test; your own repeated measurements should determine the limits you enforce.
