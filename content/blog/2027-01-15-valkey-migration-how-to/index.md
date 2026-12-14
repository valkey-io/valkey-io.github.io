+++
title = "Before you migrate to Valkey: does your data need to move?"
date = 2027-01-15
description = "Switching to Valkey doesn't mean your data has to come with you. Find out whether it needs to move, and what leaving it behind costs."
authors = ["dragosandriciuc"]
 
[taxonomies]
blog_type = ["How-to"]
 
[extra]
featured = false
featured_image = "/assets/media/featured/random-01.webp"
+++
 
By default, Valkey 9.2.1 reads RDB (Valkey Database) snapshot format versions 1 to 11, plus the versions Valkey itself writes.
If the server you're leaving writes any other version, Valkey won't load its snapshot, and it can't replicate from it either.
Before you look for a way around a snapshot Valkey can't read, ask whether your data needs to move at all.
If that server is a cache in front of another database, and your application reloads data on a miss, an empty Valkey fills itself, at the cost of extra reads on that database until it does.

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

## What the two servers need to share

Moving data is two servers holding a conversation.
They need the same grammar: the protocol they speak.
They need the same vocabulary: the commands your application calls.
And to move the data the fastest way, they need the same alphabet: the format the source writes its snapshots in.
This post covers servers that speak the same protocol as Valkey, so the grammar is shared.
The vocabulary and the alphabet are where they differ.

### Grammar: can the servers talk?

Valkey speaks RESP (REdis Serialization Protocol), and so does every source server this post covers.
If the two servers can talk, you can copy the data key by key, whatever format the source writes to disk.
This is a logical copy.
It asks the source for its keys with `SCAN`, gets each key's type with `TYPE` and its remaining TTL with `PTTL`, reads the value with the read command for that type, and writes it to Valkey.
Nothing in that exchange depends on the snapshot format.

In the lab, a source server that writes format version 12 failed both the snapshot and the replication checks against Valkey 9.2.1, and a logical copy still moved its keys.

<!-- TODO in the lab, add C-LOGICAL row for the v12 source (keys copied and skipped), and the same for the v17 source -->

Before you rely on it, check that the source answers the commands a logical copy needs:

```bash
valkey-cli -h <source-host> -p <source-port> PING
valkey-cli -h <source-host> -p <source-port> --scan --count 1000 | head -3
valkey-cli -h <source-host> -p <source-port> TYPE <key>
valkey-cli -h <source-host> -p <source-port> PTTL <key>
```

<!-- TODO: here I must add the lab results, working on them rn -->

Talking moves the values, but not everything about them:

* The copy script in the docs skips HyperLogLogs; rebuild them on Valkey from the data you built them from.
* Members of a set or sorted set that expire one by one are copied without their expirations.
* Keys created by a module fail unless Valkey loads an equivalent module.

The [migration guide](https://valkey.io/topics/migration-standalone/#logical-copy) has a copy script you can start from.
A logical copy moves one key at a time, and the source has to stop taking writes for the whole copy; [What talking costs](#what-talking-costs) shows how long that takes.
