+++
title = "Beyond the UI: MCP and OpenTelemetry in Valkey Admin 1.4"
description = "Valkey Admin 1.4 adds a read-only MCP server, so AI assistants such as Claude Code, Cursor, Codex and Kiro can ask it for server info, big keys and hot keys. It also exports the memory, keyspace and CPU metrics behind its charts over OpenTelemetry."
date = 2026-12-21
draft = true
authors = ["bblan0803", "argusli", "nassery318"]

[taxonomies]
blog_type = ["Announcements"]

[extra]
featured = false
featured_image = "/blog/whats-new-in-valkey-admin-1-4/hero.webp"
og_image = "/blog/whats-new-in-valkey-admin-1-4/og.webp"
+++

When one shard of your Valkey cluster runs out of memory, Valkey Admin shows you which keys fill it and how its memory grew, but you still leave the UI to find the code that writes those keys and to compare the growth with your application metrics.
Valkey Admin 1.4 introduces a read-only [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server, so an AI assistant such as Claude Code, Cursor, Codex or Kiro can ask Valkey Admin for server info, big keys and hot keys while it works on your code.
It also exports the memory, keyspace and CPU metrics behind its charts over OpenTelemetry, so you can send them to Prometheus or any other OpenTelemetry backend and chart them next to your application metrics.

## What you need

- For the MCP server, Valkey Admin in Web mode, for example the Docker image. The desktop app does not run it, and a Kubernetes deployment can run it from Valkey Admin 1.5.
- For hot keys, Valkey 8.0 or later in cluster mode, with `cluster-slot-stats-enabled yes` and an LFU `maxmemory-policy` such as `allkeys-lfu`. An LFU policy also changes which keys Valkey evicts when memory is full. Server info and big keys work without these settings.
- About 150 MB of RAM on the Valkey Admin host for each metrics collector, and more for a large cluster. From 1.5, one collector covers a whole cluster and runs all the time.
- For OpenTelemetry export, an OpenTelemetry Collector that Valkey Admin can reach over the OpenTelemetry protocol (OTLP) on HTTP.

Tool results, key names included, go to your AI assistant and its model provider.
If your key names contain user IDs or other customer data, check that you can share them with that provider before you connect an assistant.

## An MCP server for your AI assistant

An AI assistant can run `SCAN` and `MEMORY USAGE` through `valkey-cli`, but across a cluster it has to do that on every primary and merge the results before it can tell you which keys are the largest.
Valkey Admin already does that work for its UI, and the MCP server hands the result to the assistant.

We tried the MCP server on a test cluster with three primaries.
We opened Claude Code in the repository that has the cluster's seed script and asked which key uses the most memory and which code writes it.
Claude Code called the MCP tool `get_big_keys` once and searched the repository.
It answered that the largest key is `leaderboard:alltime`, a sorted set of about 17.7 MB on `127.0.0.1:7003`, and that lines 139 to 144 of `seed.py` write it.

![Claude Code answering which key uses the most memory in a Valkey cluster and where the repository writes it, naming the sorted set leaderboard:alltime at about 17.7 MB on node 127.0.0.1:7003 and lines 139 to 144 of seed.py](valkey-admin-mcp_03-largest-key-and-code-in-claude-code.png)

The MCP server has three tools in Valkey Admin 1.4.

- `get_server_info` returns the `INFO` and memory data behind the dashboard, for the node that Valkey Admin connected to.
- `get_big_keys` returns the largest keys with their type, size, TTL and node. From 1.5, it reads the latest scan that the metrics collector stored, and the collector scans all keys every 10 minutes by default, sending about three commands for each key.
- `get_hot_keys` returns the most frequently accessed keys across a cluster.

To learn how Valkey Admin finds these keys, see our earlier posts on [big keys](/blog/finding-big-keys-in-a-running-valkey-cluster/) and [hot keys](/blog/introducing-valkey-admin-1-0-visual-cluster-management-for-valkey/#finding-hot-keys-without-slowing-down-your-cluster).

Valkey Admin 1.5 adds three more tools.

- `get_command_logs` returns recent slow commands, large requests or large replies, on Valkey 8.1 or later.
- `get_cluster_topology` returns every node's address, role and primary, with memory and CPU for each primary.
- `get_key_metadata` returns the type, TTL, memory use and element count of the keys you name.

## OpenTelemetry metrics for your dashboards

To see what your application did when a shard started to fill, you switch between Valkey Admin and your application dashboards and match timestamps by eye.
Valkey Admin already polls each node it monitors with `INFO MEMORY`, `INFO KEYSPACE` and `INFO CPU`, every 5 seconds by default, to draw the dashboard charts.
When you turn export on, it pushes metrics from those same replies to an [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/) over OTLP, and it sends no extra commands to Valkey.
The Collector sends them on to Prometheus or any other backend that accepts OpenTelemetry data, where you can chart them next to your application metrics.
Valkey Admin keeps about one day of chart data for each node by default, and you choose how long Prometheus keeps it.

We tried the export on the same test cluster.
We pointed it straight at [Prometheus, which also accepts OTLP](https://prometheus.io/docs/guides/opentelemetry/), and charted the metrics in Grafana.
A script added scores to `leaderboard:alltime`, the key that Claude Code found, in two three-minute bursts and reported its write count as an application metric.
Used memory on `127.0.0.1:7003`, the primary that stores the key, climbed from 21 MB to 64 MB during the bursts, and used memory on the other two primaries stayed flat.

![Grafana dashboard with two panels on one time axis, an application metric with two bursts of 1,000 scores written per second, and used memory for three primaries from the metrics that Valkey Admin exports, where 127.0.0.1:7003 climbs from 21 MB to 64 MB during the bursts and the other two stay flat](valkey-admin-otel_01-memory-next-to-write-rate-in-grafana.png)

The export has three groups of metrics, all raw `INFO` fields, so you compute ratios and rates in your backend.

- Memory, with 20 metrics from `INFO MEMORY` such as `valkey.memory.used` and `valkey.memory.fragmentation_ratio`
- Keyspace, with the number of keys and of keys with an expiry in each database
- CPU, with CPU time for the process, the main thread and forked children

The export does not include hot keys, big keys or command logs, because key names as labels would make the number of series unbounded.
You read those in the Valkey Admin UI or through the MCP tools.
For client, throughput and replication metrics, add the exporters from [Monitoring Valkey with Prometheus](/blog/monitoring-valkey-with-prometheus/).

## Turning them on

The MCP server and OpenTelemetry export are both off by default, and in a Docker deployment you turn each one on with environment variables on the Valkey Admin server container.
From 1.5, Valkey Admin starts its metrics collectors from a [collector file](https://valkey-admin.valkey.io/configuration/collectors/), so you also write that file, with one entry for each cluster or standalone node, and create a separate collector account on every node.
Those metrics collectors export the OpenTelemetry metrics, and four of the MCP tools (server info, big keys, hot keys and command logs) read from them.

For the MCP server, set `VALKEY_ADMIN_MCP_ENABLED=true` and follow the [MCP page in the Valkey Admin docs](https://valkey-admin.valkey.io/features/mcp/), which also lists each tool's parameters.
The MCP server takes no commands from the assistant, and it connects as a dedicated Valkey user that you create, so Valkey's ACL decides what it can read.
If you use the [ACL rule from the docs](https://valkey-admin.valkey.io/features/mcp/#read-only-valkey-user), that user can see key names, types and sizes, but it cannot read values or write.
It can still read the command log, and parts of values can appear there in the arguments of slow or large commands.
Valkey Admin itself has no authentication, so keep port `8080` on loopback, as the [Docker example in the docs](https://valkey-admin.valkey.io/features/mcp/#enable-it-in-docker) does.

For OpenTelemetry export, set two variables:

```bash
METRICS_OTEL_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=http://<collector-host>:4318
```

The [OpenTelemetry Export page](https://valkey-admin.valkey.io/features/otel-export/) in the docs has the Collector setup, the variables for each mode, the full metric table and the limitations.

## Join the community

We invite you to try both, and to tell us in a [GitHub issue](https://github.com/valkey-io/valkey-admin/issues) which view you want your assistant to read next and which metrics you want exported.
The [release notes](https://github.com/valkey-io/valkey-admin/releases) have everything else, including [Key Browser pagination for large hashes, lists, sets and sorted sets](https://github.com/valkey-io/valkey-admin/pull/599) (1.4) and [`valkey-cli` quoting rules in Send Command](https://github.com/valkey-io/valkey-admin/pull/622) (1.5).

A special thank-you to the people behind this release.
[@nassery318](https://github.com/nassery318) built the MCP server, and [@ArgusLi](https://github.com/ArgusLi) built the OpenTelemetry export.
[@RajGahoi](https://github.com/RajGahoi) added a [hint that Web mode does not save passwords](https://github.com/valkey-io/valkey-admin/pull/564) and fixed a [total key count bug in the Key Browser](https://github.com/valkey-io/valkey-admin/pull/597).
This release also welcomed first-time contributors: [@yanamolo](https://github.com/yanamolo) ([memory sizes of 1 TB and above](https://github.com/valkey-io/valkey-admin/pull/596), [reconnect retries on standalone nodes](https://github.com/valkey-io/valkey-admin/pull/598)) and [@danielfrankcom](https://github.com/danielfrankcom) ([docs search across Valkey sites](https://github.com/valkey-io/valkey-admin/pull/586)).
