+++
title = "Before you migrate to Valkey: does your data need to move?"
date = 2027-01-15
description = "Switching to Valkey doesn't mean your data has to come with you. Find out whether it needs to move, and what leaving it behind costs for you."
authors = ["dragosandriciuc"]
 
[taxonomies]
blog_type = ["How-to"]
 
[extra]
featured = false
featured_image = "/assets/media/featured/random-01.webp"
+++
 
Your organization is upgrading its data infrastructure, and you are tasked with a report on moving your application to Valkey.
Before the report can say how to move it, it has to answer two other questions.
Can Valkey understand the server it's coming from?
And does your data need to move at all?
This post walks through both, using a source server Valkey 9.2.1 can talk to but can't read by default: its snapshots and replication both failed in my tests, and a key-by-key copy still moved every key in my test set.
The second question is the one in the title, and it's easier to answer once you know what the first one costs.

<!-- TODO: scope block (lab setup, 212 test keys, stress run size), add once the post is written -->

## Finding out what the two servers need to share

Let's start with the first question, because its answer decides how your data can move, and what that costs.
Moving data from one server to another is similar to holding a conversation.
Both servers need to understand the same grammar, which is the protocol they speak.
They also need to know a similar vocabulary, which is the commands your application calls.
To move the data by snapshot or replication, both servers need to have the same alphabet, that is the format the source writes its snapshots in.
Think of the two servers as regional variants of one language: they understand each other when they talk, but one can't always read what the other has written.
The examples and results of this post cover servers that speak the same protocol as Valkey, so the grammar is shared by both servers.
The vocabulary and the alphabet are where they differ.

### Grammar: can the servers talk?

Valkey speaks RESP (REdis Serialization Protocol), and so does every source server this post covers.
If the two servers can talk the same language this means you can copy the data key by key, whatever format the source writes to disk.
This is called a logical copy. <!--to link to logical copy in docs-->
It asks the source for its keys with [`SCAN`](https://valkey.io/commands/scan/), gets each key's type with [`TYPE`](https://valkey.io/commands/type/) and its remaining TTL with [`PTTL`](https://valkey.io/commands/pttl/), reads the value with the read command for that type, and writes it to Valkey.
Nothing in that exchange depends on the snapshot format.

In the lab I ran, a source server that writes format version 12 failed both the snapshot and the replication checks against Valkey 9.2.1 with default settings, and a logical copy still moved its keys.

| Source | Replication | Snapshot copy | Logical copy |
|---|---|---|---|
| v12 source | fail: `Can't handle RDB format version 12` | fail: `Can't handle RDB format version 12` | pass: 212 keys copied, 0 skipped, 212 on Valkey, 0 problems |
| v17 source | fail: `Can't handle RDB format version 17` | fail: `Can't handle RDB format version 17` | pass: 212 keys copied, 0 skipped, 212 on Valkey, 0 problems |

[`MIGRATE`](https://valkey.io/commands/migrate/) failed for both with `ERR DUMP payload version or checksum are wrong`.

Before you rely on it, you can check that the source answers the commands a logical copy needs with the following commands:

```text
valkey-cli -h <source-host> -p <source-port> PING
valkey-cli -h <source-host> -p <source-port> --scan --count 1000 | head -3
valkey-cli -h <source-host> -p <source-port> TYPE <key>
valkey-cli -h <source-host> -p <source-port> PTTL <key>
```

Talking moves the values, but not everything about them:

* The copy script in the docs skips a key when the source's `TYPE` replies `hyperloglog`; rebuild it on Valkey from the data you built it from.
  On both sources here, `TYPE app:hll` replied `string`, so the HyperLogLog was copied and `PFCOUNT` returned 3 on Valkey.
* Members of a set or sorted set that expire one by one are copied without their expirations.
* Keys created by a module fail unless Valkey loads an equivalent module.

The [migration guide](https://valkey.io/topics/migration-standalone/#logical-copy) has a copy script you can start from.
A logical copy moves one key at a time, and the source has to stop taking writes for the whole copy; [What talking costs](#what-talking-costs) shows how long that takes.

### Vocabulary: does Valkey know your application's commands?

<!-- TODO: INFO COMMANDSTATS on the source (C-CMDSTATS: 43 entries), C-CMD rows, link to the command mapping page -->

### Alphabet: can Valkey read the source's snapshot?

The table in [Grammar](#grammar-can-the-servers-talk) already shows what Valkey 9.2.1 does with both sources by default.

<!-- TODO: RDB versions 1 to 11 plus Valkey's own by default; head -c 9 dump.rdb (REDIS0012); strict vs relaxed table from the benchmark file; field-TTL hash caveat (opcode 25) -->

## What talking costs

<!-- TODO: stress run: key count, size, time; writes stopped for the whole copy -->

## Decide whether your data has to move

Switching your application to Valkey and moving your data are two separate decisions.
You can point your clients at Valkey and leave every key behind.
Whether that's safe depends on where else that data lives. <!--To give examples.-->

Sort what your current server holds into three groups:

* **Data your application rebuilds on a miss.**
  When a key is missing, the application reads it from another database and writes it back.
  An empty Valkey fills up again as the application runs.
* **Data that something else writes in.**
  A pipeline, batch job, or another service fills the keys.
  An empty Valkey stays empty until that job runs again.
* **Data that lives nowhere else.**
  For example sessions, queues, rate-limit counters, or streams.
  If you leave it behind, it's gone.

Only the first group can stay behind, and it costs you extra reads on that database until Valkey warms up.

## Pick a path

<!-- TODO: matrix: rows = which layers match; columns = method, online/offline, downtime; CTA: migration docs -->
