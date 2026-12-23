+++
title = "Finding hot keys in Valkey"
date = 2026-09-14

description = "A single hot key saturates one server while the rest of the fleet looks idle, and no amount of resharding helps. Valkey 9.2 adds server-side hot key detection. Here is how it works, what it reports, and what it costs to leave running."
authors = ["alonare"]
[taxonomies]
blog_type = ["Technical Deep Dive"]

[extra]
featured = false
featured_image = "/assets/media/featured/random-03.webp"
+++

A hot key is one of the few workload problems that capacity cannot fix: a key lives in one slot and a slot lives on one shard, so no number of new shards can split a single key, and in standalone mode there is nowhere to spread the load at all.
It is also hard to see, because one server pinned at 98% CPU while its neighbours coast at 30% averages away to nothing on the dashboard everyone watches.

Valkey 9.2 answers the question directly.
[`HOTKEYS GET`](https://valkey.io/commands/hotkeys-get/) returns the hottest keys a node saw in its last completed window with an estimated rate for each, and enabled at the default sampling percentage it costs under 1% of throughput — cheap enough to leave running before an incident rather than enable during one.

This post covers why the existing tools do not answer that question, how the detector works, and what it costs.

## Why hot keys are hard to find

Valkey already reports a great deal about a workload, but nothing that names the key taking the traffic.

`valkey-cli --hotkeys` reads the least-frequently-used (LFU) counters through [`OBJECT FREQ`](https://valkey.io/commands/object-freq/), so it stops with an error unless `maxmemory-policy` is one of the `*lfu` policies — not the default `noeviction`, and not an LRU policy, which many caches run.
Where it does run it walks the entire keyspace, and those counters measure long-run popularity with decay rather than what is taking traffic *right now*.

[`CLUSTER SLOT-STATS`](https://valkey.io/commands/cluster-slot-stats/) shortens that walk rather than replacing it, pointing at the hot slot so only that slot needs scanning, and it is the right tool in its own right for judging whether data is unevenly distributed and whether resharding will help.
A single slot still holds a great many keys, so `OBJECT FREQ` has to run across all of them.

[`MONITOR`](https://valkey.io/commands/monitor/) reports accesses in real time, but the documentation measures a single `MONITOR` client cutting throughput by more than 50% [^1], so collecting a meaningful sample means loading the node that is already saturated.

Client-side sampling works when every client is already instrumented; instrumenting them during an incident is not a plan.

Everything that inspects stored data also shares one blind spot: a key that does not exist leaves nothing to scan, so a client hammering a missing key — a bad cache key template, for instance — is invisible to a keyspace walk.

## Balancing memory efficiency with accuracy

The question is far smaller than the traffic behind it.
A node serving 200,000 requests per second across millions of keys needs an answer that is ten key names long, which calls for a compact list of the heavy hitters: maintained by the server, and cheap enough to leave running before an incident rather than enabled during one.

Exact counting fails first. A counter per key adds several bytes to every key stored, and across billions of keys that overhead dwarfs the question it answers.

The first proposal came from [li-benson](https://github.com/li-benson) in [#2965](https://github.com/valkey-io/valkey/pull/2965), using a Count-Min Sketch (CMS).
A CMS estimates how often a given key was seen but cannot rank on its own, so it needs a companion structure and an admission rule — in #2965 an absolute, operator-configured requests-per-second threshold, which has no correct setting across shards of different size — and it costs several hashes on the hot path.

Space-Saving, which is what shipped [^2], folds the ranking into one bounded structure.
It holds `K` slots, each carrying a key name, its database, a count, and an error bound. On each sampled access:

- if the key already holds a slot, increment its count;
- if a slot is free, take it;
- otherwise displace the slot with the smallest count, and give the arriving key that count plus one.

That is one hash on the hot path rather than one per row.

The displacement rule is what makes the structure rank.
A new key inherits the score of the key it displaced, so it arrives on probation rather than at zero: a genuinely hot key climbs past that score quickly, while a key touched once sits at the bottom of the list and is displaced in its turn.
(This happens inside the summary and is unrelated to keyspace eviction or `maxmemory` policy.)

Ranking therefore falls out of the algorithm rather than sitting beside it, and there is one parameter to set: `K`, the number of slots.
It fixes both the length of the list and the strength of the guarantee — any key above `N/K` of the sampled accesses in a window is guaranteed to be tracked, where `N` is the number of samples in that window.
More slots buy a longer list and a lower floor at once.
Each entry also tracks its own error bound internally, though the reply does not expose it.

Rates come from a window that completes and freezes rather than from a running counter.
A cumulative counter never forgets, so yesterday's hot key can outrank today's, and exponential decay would need a clock read on every sampled access plus a half-life to tune.

## What changes for you

Detection is off by default and costs nothing while off.
Turned on, the answer is waiting when you go looking: you notice one server is hot, ask what it is busy with, and read the list.

```text
127.0.0.1:6379> CONFIG SET hotkeys-top-k 16
OK
127.0.0.1:6379> HOTKEYS GET
1) 1) "key"
   2) "product:8fd21a"
   3) "db"
   4) (integer) 0
   5) "qps"
   6) (integer) 48200
```

Each entry names the key, the database it was accessed in, and its estimated accesses per second, sorted highest first [^3].

A node keeps one summary of `hotkeys-top-k` slots, and an entry is identified by key name and database together.
Every database on the node therefore competes for the same slots, and one key name used in two databases occupies two of them and can appear twice in the reply.
Detection is per node, so you query each node and combine the answers yourself — replicas included.
The server does not count the replication stream, so a read-hot key served by replicas shows up on those replicas, while writes show up on the primary.

`HOTKEYS` reports load whether or not the key exists, so even commands that access non-existent keys are tracked.

Three parameters control it, all settable at runtime:

| Parameter | Default | Range | Meaning |
| --- | ---: | ---: | --- |
| `hotkeys-top-k` | 0 | 0–1000 | How many keys to track. Setting it to `0` disables tracking |
| `hotkeys-sampling-percentage` | 1 | 1–100 | Percentage of key accesses sampled |
| `hotkeys-window-seconds` | 1 | 1–300 | Length of the reporting window |

Two numbers decide how much of that list to trust, and both follow from the parameters rather than from anything the server reports.

The first is the guarantee floor. Any key above `N/K` of the sampled accesses in a window was certainly tracked, and because the reply scales sampled counts back up, in reported units that floor is roughly the node's own key-access rate divided by `hotkeys-top-k` — about 12,500 accesses per second for a node serving 200,000 with `K` at 16.
Only a larger `K` lowers it. A longer window collects more samples but raises `N` in proportion, so the floor stays where it is.

The second is resolution, which is a different thing. One sampled access stands for `100 / hotkeys-sampling-percentage` real ones spread over the window, so reported rates arrive in steps of roughly `100 / (sampling-percentage × window-seconds)` accesses per second.
At the defaults — 1% over one second — every value is a multiple of 100, which is why the entry above reads 48,200, and a key needs to be in the region of 10,000 accesses per second before its figure is worth reading closely.
Raising the sampling percentage or lengthening the window refines that step. Neither moves the guarantee floor.

## Benchmarks

A server at 98% CPU is where a heavy diagnostic hurts most, so the cost of leaving detection on is the thing to measure.

| Property | Value |
| --- | --- |
| Instances | 2 × `c7g.16xlarge`, same availability zone, client and server on separate machines |
| Valkey | `unstable` at the commit that merged the feature [^2] |
| Dataset | 3,000,000 keys, 512-byte values |
| Workload | 20% `SET` / 80% `GET`, uniform random key selection, 800 connections |
| Disabled | TLS, replicas, cluster mode, I/O threads |
| Per run | 20s warm-up (excluded), then 60s measured |
| Repetitions | 5 per configuration, order reshuffled between repetitions |
| Total | 270 measured runs |

With detection off, throughput is unchanged: nothing on the access path runs.
Every figure below is the reduction in total throughput against that baseline.

### Throughput impact

![Reduction in throughput against sampling percentage, by key name length](images/sampling-cost.png)

| Key name length | 1% sampling | 10% | 50% | 100% |
|---|---:|---:|---:|---:|
| 16 B | +0.43% | +0.92% | +2.40% | +1.89% |
| 32 B | −0.25% | +0.57% | +0.96% | +2.13% |
| 64 B | +0.08% | +0.33% | +1.66% | +2.64% |
| 128 B | +0.29% | +0.47% | +1.82% | +3.94% |
| 256 B | +0.74% | +1.39% | +4.12% | +7.10% |
| 512 B | +0.49% | +1.87% | +7.14% | **+12.05%** |

Sampling rate alone does not set the cost — the length of the key *names* scales it, because displacement copies the key name and a longer name costs more to copy.
At the 1% default the reduction stays below **0.75%** at every key size tested.
At 100% sampling it is 1.9% with 16-byte names and **12.05% with 512-byte names**.

Tracking more keys is close to free: at 100% sampling with 16-byte names, every `hotkeys-top-k` from 1 to 64 landed between 1.2% and 2.1%.
Widening the list is therefore the cheaper way to lower the `N/K` floor: it costs less than raising the sampling rate, and unlike a longer window it actually lowers the floor.

### Latency

![GET p99 latency against sampling percentage](images/latency.png)

The bottleneck is one saturated thread — server CPU measured 1.00 core in all 270 runs, baseline included — so latency tracks throughput.
With 512-byte key names, `GET` p99 moves from 7.71 ms to 8.78 ms as sampling goes from off to 100%; with 16-byte names, from 6.93 ms to 7.07 ms.
There is no cliff anywhere in the sweep: the cost rises smoothly with the sampling percentage, so raising sampling is a known quantity rather than a gamble.
How large that quantity is depends on key name length. With short names it is affordable on a busy server; at 512 bytes, 100% sampling costs 12% of throughput, which is not a change to make on a node that is already saturated.

## Known limitations

**The benchmark is one workload on one machine type.** Keys were drawn uniformly at random, so almost every sampled access displaces a slot and copies a key name; a skewed workload, where a hot key genuinely exists, does less copying, so the uniform case is the expensive one.
Run-to-run variation reached 2% at 16-byte key names, which is why that row is not monotonic and the −0.25% at 32 B is not a speed-up.

**There is no long-term history.** `HOTKEYS GET` retains the window that closed most recently, one second by default, until a later rotation replaces it. Poll and store the results to preserve hot keys across subsequent windows.

**The reply carries no confidence figure.** With no real heavy hitters you still get `hotkeys-top-k` entries, because the slots always hold something, and their rates describe slot churn rather than a skew in your traffic.
The floor and resolution above are what tell you whether the ordering means anything.

**Reads and writes share one summary**, so a write-hot key and a read-hot key look identical in the reply, and memory grows with `hotkeys-top-k` and with key length because every entry owns a copy of its key name.

The [hot keys documentation](https://valkey.io/topics/hotkeys/) covers the rest: exactly which accesses count, how windows rotate and when one is dropped, and why statistics stay under the old name after `RENAME`, `MOVE` or `SWAPDB`.

## Try it

None of this retires the existing tools: `MONITOR` is still right when you need every command, and `CLUSTER SLOT-STATS` is still how you judge slot distribution and resharding.

`HOTKEYS GET` is an admin command, in the `@admin` and `@dangerous` ACL categories, and `CONFIG SET` needs admin rights too, so run these as a user that has them:

```bash
valkey-cli CONFIG SET hotkeys-top-k 16
valkey-cli CONFIG SET hotkeys-sampling-percentage 100
# send skewed traffic, wait at least one window, then:
valkey-cli HOTKEYS GET
```

It should name the keys you skewed towards, at roughly the rate you sent them; sampling every access keeps those rates fine-grained enough to compare against what you sent, where the 1% default would round them to the nearest 100.
Once you have the name, the fix depends on which kind of hot key it is, and the reply will not tell you: a read-hot key can be spread across replicas or cached in the client, while a write-hot key has to be split across several keys or rate-limited.

Then leave `hotkeys-top-k 16` on at the default sampling percentage and poll it into whatever you already use for metrics, so the next time one server runs hot the answer is waiting.

## References

[^1]: [`MONITOR` command reference — cost of running MONITOR](https://valkey.io/commands/monitor/)
[^2]: [PR #3708 — Server-side hot key detection](https://github.com/valkey-io/valkey/pull/3708)
[^3]: [`HOTKEYS GET` command reference](https://valkey.io/commands/hotkeys-get/)
