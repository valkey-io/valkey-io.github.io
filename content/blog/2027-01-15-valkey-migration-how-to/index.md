+++
title = "Before you migrate to Valkey: does your data need to move?"
date = 2027-01-15
description = "Switching to Valkey doesn't mean your data has to come with you. Find out whether it needs to move, and what moving it costs you."
authors = ["dragosandriciuc"]
draft = true
 
[taxonomies]
blog_type = ["How-to"]
 
[extra]
featured = false
featured_image = "/assets/media/featured/random-01.webp"
+++
 
Your organization is upgrading its data infrastructure, and you are tasked with a report on moving your application to Valkey.
Before the report can say how to move it, it has to answer two other questions.
Does your data need to move at all?
And can Valkey understand the server it's coming from?
This post walks through both, using a source server Valkey 9.2 can talk to but can't read by default: its snapshots and replication both failed in my tests, and a key-by-key copy still moved every key in my test set.
The first question is the one in the title, and the answer can save you the rest of the work.

My tests in this post ran on my laptop, in a small lab with standalone servers in containers.
It used 212 test keys for the checks, one run per check, and a stress run with 1,360,005 keys for [What talking costs](#what-talking-costs).
Real applications mix data types and traffic on the same server, so treat this post as a way to work through the decision, not a verdict on your setup.

## Decide whether your data has to move

Switching your application to Valkey and moving your data are two separate decisions.
Sort what your current server holds into three groups:

* **Data your application rebuilds on a miss.**
  An empty Valkey fills up again as the application runs, at the cost of extra reads on the database behind it.
* **Data that something else writes in.**
  An empty Valkey stays empty until that job runs again, so re-run the job or move the data.
* **Data that lives nowhere else.**
  For example sessions, queues, rate-limit counters, or streams: it has to move.

If everything is in the first group, start Valkey empty and stop here.
Otherwise, the rest of this post shows how your data can move, and [What talking costs](#what-talking-costs) shows what that costs.

## Finding out what the two servers need to share

Now the second question, because its answer decides how your data can move, and what that costs.
Moving data from one server to another is similar to holding a conversation.
Both servers need to understand the same grammar, which is the protocol they speak.
They also need to know a similar vocabulary, which is the commands your application calls.
To move the data by snapshot or replication, Valkey needs to read the source's alphabet, that is the format the source writes its snapshots in.
Think of the two servers as regional variants of one language: they understand each other when they talk, but one can't always read what the other has written.
The examples and results of this post cover servers that speak the same protocol as Valkey, so the grammar is shared by both servers.
The vocabulary and the alphabet are where they differ.

### Grammar: can the servers talk?

Valkey speaks RESP (REdis Serialization Protocol), and so does every source server this post covers.
If the two servers can talk the same language, you can copy strings, hashes, lists, sets, sorted sets and streams key by key, whatever format the source writes to disk.
Keys of other types, such as those created by modules, are skipped and listed, so check which types your source holds before you choose this method.
This is called a [logical copy](https://valkey.io/topics/migration-standalone/#logical-copy).
It asks the source for its keys with [`SCAN`](https://valkey.io/commands/scan/), gets each key's type with [`TYPE`](https://valkey.io/commands/type/) and its remaining TTL with [`PTTL`](https://valkey.io/commands/pttl/), reads the value with the read command for that type, and writes it to Valkey.

In the lab I ran, a source server that writes format version 12 failed both the snapshot and the replication checks against Valkey 9.2 with default settings, and a logical copy still moved its keys.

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

Talking moves the values, but not everything about them.
Streams arrive with their entries but without their consumer groups.
On both sources, the group, its pending entry and its last-delivered ID were missing on Valkey, and the copy still reported the stream as copied.
Recreate each group with [`XGROUP CREATE`](https://valkey.io/commands/xgroup-create/), using the last-delivered ID that [`XINFO GROUPS`](https://valkey.io/commands/xinfo-groups/) shows on the source.
Entries that a consumer read but didn't acknowledge on the source aren't delivered again.
Before you stop writes, let consumers finish their pending work, so that [`XPENDING`](https://valkey.io/commands/xpending/) on the source shows no pending entries.

The [migration guide](https://valkey.io/topics/migration-standalone/#logical-copy) has a copy script you can start from.
A logical copy moves one key at a time, and the source has to stop taking writes for the whole copy; [What talking costs](#what-talking-costs) shows how long that takes.

### Vocabulary: does Valkey know your application's commands?

Two servers can share the grammar and still use different words.
A command your application calls on the source may not exist in Valkey, or Valkey may have it under a different name with different arguments.

Start with the commands your application actually uses.
[`INFO COMMANDSTATS`](https://valkey.io/commands/info/) on the source lists every command it has run since it started, with how often each one ran and failed.
Run it after the source has served real traffic for a while, because a restart or `CONFIG RESETSTAT` empties the list.

Then ask Valkey whether it knows each of them.
[`COMMAND INFO`](https://valkey.io/commands/command-info/) replies with nil for a command Valkey doesn't have.
This loop, for example, asks about each command and prints only the ones Valkey doesn't know:

```bash
valkey-cli -h <source-host> -p <source-port> INFO commandstats \
  | grep -o '^cmdstat_[^:]*' | sed 's/^cmdstat_//' \
  | while read -r cmd; do
      [ -n "$(valkey-cli -h <valkey-host> -p <valkey-port> COMMAND INFO "$cmd")" ] || echo "not in Valkey: $cmd"
    done
```

On the v12 source, after my copy tests, the loop printed nothing: Valkey 9.2 knew all 39 commands, subcommands such as `config|get` included.
On the v17 source, where I added a vector set and a JSON document after the copy tests, it printed:

```text
not in Valkey: VADD
not in Valkey: json.set
not in Valkey: VSIM
```

A command Valkey doesn't know comes back as an `unknown command` error after the switch.
The [command mapping page](https://valkey.io/topics/migration-command-mapping/) lists commands that other servers have and the Valkey command to use instead, including what changes in the arguments and the reply.

To catch differences in arguments and replies, point a staging copy of your application at Valkey and run tests that check the expected replies.
Also watch `failed_calls` in Valkey's own `INFO COMMANDSTATS` for commands that return errors.

### Alphabet: can Valkey read the source's snapshot?

The table in [Grammar](#grammar-can-the-servers-talk) already shows what Valkey 9.2 does with both sources.
By default, Valkey 9.2 reads RDB format versions 1 to 11, plus versions 80 and 81, which Valkey itself writes, and refuses the rest.
The first nine bytes of a snapshot show which version you have:

```bash
head -c 9 dump.rdb; echo
```

On a snapshot written by Valkey 9.2, it printed:

```text
VALKEY081
```

The digits after the name are the format version, 81 in this case.

If the source writes a version Valkey refuses, you can ask Valkey to try anyway with `rdb-version-check relaxed`.
In relaxed mode, Valkey skips the version check and reads the file.
If it meets a record it doesn't understand, the whole load fails: Valkey exits if it was loading a snapshot at startup, and a replica keeps no keys.

| Source | Default | `relaxed` |
|---|---|---|
| v12 source | fail | replication and snapshot copy: 212 of 212 keys |
| v17 source | fail | fail: `Can't handle foreign type or opcode 27 in RDB with version 17` |

When relaxed mode fails, the logical copy from [Grammar](#grammar-can-the-servers-talk) still moves the data.

## What talking costs

A logical copy stops writes on the source for as long as it runs, so its duration is your downtime.
In my stress runs, copying 1,360,005 keys to Valkey 9.2 took between 12 and 27 minutes on the same laptop, about 850 to 1,900 keys per second, with no keys missing; Valkey used 686 MB afterwards.
Checking every key on Valkey took another 85 to 198 seconds.
The source, Valkey and the copy script all ran in containers on one laptop (Intel Core Ultra 7 165U, 32 GB RAM, NVMe SSD, Docker Desktop on Windows 11), so they shared its CPU, memory and disk, and the copy didn't cross a real network.

Your rate will differ with your hardware, network and key sizes, so measure it with a copy of your own data first.
If the copy takes longer than your application can go without writes, starting Valkey empty for the data that allows it, or replicating where Valkey can read the source, costs you less.

## What to do next

Before you write the report, make sure you run these checks against your own source:

1. Sort your data into the three groups from [Decide whether your data has to move](#decide-whether-your-data-has-to-move).
   If all of it rebuilds on a miss, you can start Valkey empty and skip the rest.
2. Run the `COMMAND INFO` loop from [Vocabulary](#vocabulary-does-valkey-know-your-application-s-commands) and change any call Valkey doesn't know.
3. Read your snapshot's version with `head -c 9`, and try replicating a test Valkey from your source.
4. Pick the method from what step 3 showed:

| What step 3 showed | Method | Writes during the move | Downtime |
|---|---|---|---|
| Valkey replicates from the source, by default or in relaxed mode | Replication, then switch | Keep running until the switch | Seconds |
| Valkey can't read the source's snapshot | Logical copy | Stopped for the whole copy | 12 to 27 min for 1.36M keys in my lab |

The [migration guide](https://valkey.io/topics/migration/) has the step-by-step for each method, including the checks in step 3.
Moving from a server this post doesn't cover? Share what your checks showed in the [GitHub discussions](https://github.com/orgs/valkey-io/discussions), so others moving from the same server can find it.
