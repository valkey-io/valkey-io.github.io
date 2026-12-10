+++
title = "Exporting Valkey Metrics with OpenTelemetry in Valkey Admin 1.4"
description = "Valkey Admin 1.4 can push the memory, keyspace, and CPU metrics that it already collects to an OpenTelemetry Collector. This post shows what it exports and how to run the full pipeline with Prometheus and Grafana on your laptop."
date = 2026-12-10
authors = ["argusli", "bblan0803"]

[taxonomies]
blog_type = ["How-to"]

[extra]
featured = false
+++

When your Valkey metrics and your application metrics live in separate tools, correlating an incident means switching between browser tabs and comparing timestamps by eye.

Valkey Admin 1.4 closes that gap. The metrics collectors that supply the Valkey Admin dashboard can now push the same data to an [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/). From the Collector, the data can then go to Prometheus, or to any other backend that accepts OpenTelemetry data.

This post explains what Valkey Admin exports, how the export works and walks through a Docker Compose stack that you can run locally in a few minutes.

## What is OpenTelemetry?

[OpenTelemetry](https://opentelemetry.io/) (OTel) is an open-source, vendor-neutral standard for telemetry data: metrics, traces, and logs. It defines a wire protocol, the OpenTelemetry Protocol (OTLP) as well as [semantic conventions](https://opentelemetry.io/docs/specs/semconv/), which are shared names, units, and instrument types for common signals.

The OpenTelemetry Collector is a separate process that receives OTLP data, processes it, and sends it to one or more backends like Prometheus, SigNoz and Jaeger.

## Why export metrics from Valkey Admin?

Valkey Admin starts one metrics collector for each Valkey node that it monitors. Each collector already sends `INFO MEMORY`, `INFO KEYSPACE`, and `INFO CPU` to its node every 5 seconds to draw the dashboard charts and the OTel export reuses those replies. This enables:

* **No extra load on Valkey**: The export uses the replies that the collector already has. It sends no extra command to Valkey.
* **No new port**: The collector pushes to the Collector. You do not open, scrape, or secure a new endpoint next to Valkey.
* **One place to change backends**: To send the metrics to a new backend, you edit the Collector configuration. Valkey Admin does not change.
* **Longer history**: By default, Valkey Admin keeps about one day of chart data for each node. Prometheus keeps data for as long as you configure it to.
* **Standard names**: While there isn't a Valkey specific OpenTelemetry Semantic Convention, the metric names, units, and instrument types follow the general OpenTelemetry conventions, such as `valkey.memory.used` in bytes.

## How the export works

The export is off by default, to turn it on, set two environment variables where the collectors run:

```bash
export METRICS_OTEL_ENABLED=true
export OTEL_EXPORTER_OTLP_ENDPOINT=http://<collector-host>:4318
```

The place where you set these variables depends on how you run Valkey Admin:

* **Docker and Web mode**: Set them on the Valkey Admin server container. The server passes its environment to every collector that it starts.
* **Desktop**: Set them in the environment that starts the app.
* **Kubernetes**: Set them on the metrics sidecar container.

Each collector pushes once per `poll_ms` of the `memory` epic, which is 5 seconds by default. Optionally, set `OTEL_RESOURCE_ATTRIBUTES=service.namespace=<name>` to group the series of one deployment under one Prometheus `job` label.

The [metrics configuration reference](https://valkey-admin.valkey.io/configuration/metrics/#opentelemetry-export) lists all the supported `OTEL_*` variables, including headers and TLS for a remote Collector.

## What metrics does Valkey Admin export?

The export has three groups of metrics, all of which are the raw `INFO` fields, so you compute ratios and rates in the backend.

- **Memory**: 20 metrics from `INFO MEMORY`, for example `used_memory`, `used_memory_rss`, `maxmemory`, `mem_fragmentation_ratio`, and the allocator and replication buffer fields.
- **Keyspace**: `valkey.db.keys` and `valkey.db.expires`, with one point for each database and a `valkey.db.index` attribute.
- **CPU**: `valkey.cpu.time` for the full process, `valkey.cpu.main_thread.time` for the main thread, and `valkey.cpu.children.time` for forked children such as a `BGSAVE`. Each point has a `cpu.mode` attribute, `user` or `system`.

In Prometheus, the names get unit suffixes, for example, `valkey.memory.used` becomes `valkey_memory_used_bytes`, and `valkey.cpu.time` becomes `valkey_cpu_time_seconds_total`.

Each collector identifies its node with resource attributes:
- The `instance` label is the node id, such as `valkey-6379`.
- The `server.address` and `server.port` attributes go on the `target_info` series.

The export does not include client counts, keyspace hits and misses, or commands processed as they are not in the replies that the collector polls.
The export also does not include hot keys, big keys, or command logs, because key names as labels would make the number of series unbounded.

The series count is small and predictable: **N × (26 + 2D)**, where N is the number of nodes and D is the number of databases that held keys.
A standalone node with keys in one database exports 28 series.

The [OpenTelemetry Export](https://valkey-admin.valkey.io/features/otel-export/) page has the full metric table.

### Example output

This is a part of the Collector's Prometheus endpoint for one node.

```text
# Server identity
target_info{db_system_name="valkey",instance="valkey-6379",job="demo/valkey",server_address="valkey",server_port="6379"} 1


# CPU
valkey_cpu_main_thread_time_seconds_total{cpu_mode="system",instance="valkey-6379",job="demo/valkey",otel_scope_name="valkey-admin-metrics",otel_scope_schema_url="",otel_scope_version="1.4.0"} 20.555763

valkey_cpu_main_thread_time_seconds_total{cpu_mode="user",instance="valkey-6379",job="demo/valkey",otel_scope_name="valkey-admin-metrics",otel_scope_schema_url="",otel_scope_version="1.4.0"} 0.383185


# Keyspace
valkey_db_keys{instance="valkey-6379",job="demo/valkey",otel_scope_name="valkey-admin-metrics",otel_scope_schema_url="",otel_scope_version="1.4.0",valkey_db_index="0"} 100000


# Memory
valkey_memory_fragmentation_ratio{instance="valkey-6379",job="demo/valkey",otel_scope_name="valkey-admin-metrics",otel_scope_schema_url="",otel_scope_version="1.4.0"} 2.12

valkey_memory_max_bytes{instance="valkey-6379",job="demo/valkey",otel_scope_name="valkey-admin-metrics",otel_scope_schema_url="",otel_scope_version="1.4.0"} 2.68435456e+08

valkey_memory_used_bytes{instance="valkey-6379",job="demo/valkey",otel_scope_name="valkey-admin-metrics",otel_scope_schema_url="",otel_scope_version="1.4.0"} 6.8156e+06
```

## Where it fits

The Valkey Admin export is a focused set of signals: memory, keyspace, and CPU. If you already run Valkey Admin, you get these signals in your metrics backend with two environment variables and no new process next to Valkey. Use the Valkey Admin UI for key-level work, such as hot keys, big keys, and command logs.

For additional metrics covering clients, throughput and replication for Prometheus specifically, follow [Monitoring Valkey with Prometheus to use redis exporter](https://valkey.io/blog/monitoring-valkey-with-prometheus/).

## Running everything locally

This Docker Compose stack runs Valkey, Valkey Admin, an OpenTelemetry Collector, Prometheus, and Grafana.

1. Create a project directory and download the Collector configuration from the Valkey Admin repository:

```bash
mkdir valkey-admin-otel && cd valkey-admin-otel
curl -O https://raw.githubusercontent.com/valkey-io/valkey-admin/v1.4.0/examples/otel/otel-collector-config.yaml
```

This [configuration](https://github.com/valkey-io/valkey-admin/blob/v1.4.0/examples/otel/otel-collector-config.yaml) receives OTLP on ports 4317 (gRPC) and 4318 (HTTP), and exposes Prometheus metrics on port 8889.

2. Create the **`compose.yml`** file:

```yaml
services:
  valkey:
    image: valkey/valkey:9.2.1-alpine
    container_name: valkey
    command: ["valkey-server", "--save", "", "--maxmemory", "256mb"]

  valkey-admin:
    image: valkey/valkey-admin:1.4.0
    container_name: valkey-admin
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      DEPLOYMENT_MODE: Web
      VALKEY_HOST: valkey
      VALKEY_PORT: "6379"
      METRICS_OTEL_ENABLED: "true"
      OTEL_EXPORTER_OTLP_ENDPOINT: http://otel-collector:4318
      OTEL_RESOURCE_ATTRIBUTES: service.namespace=demo
    depends_on:
      - valkey
      - otel-collector

  otel-collector:
    image: otel/opentelemetry-collector-contrib:0.137.0
    container_name: otel-collector
    volumes:
      - ./otel-collector-config.yaml:/etc/otelcol-contrib/config.yaml:ro
    ports:
      - "127.0.0.1:8889:8889"

  prometheus:
    image: prom/prometheus:v3.16.0
    container_name: prometheus
    volumes:
      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro
    ports:
      - "127.0.0.1:9090:9090"
    depends_on:
      - otel-collector

  grafana:
    image: grafana/grafana:13.2.7
    container_name: grafana
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      - GF_SECURITY_ADMIN_PASSWORD=admin
    depends_on:
      - prometheus
```

`VALKEY_HOST` and `VALKEY_PORT` give Valkey Admin a preconfigured connection, so it starts a collector when it starts.
The `--maxmemory` flag sets a limit, so `valkey_memory_max_bytes` is exported.

3. Create the **`prometheus.yml`** file:

```yaml
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: otel-collector
    honor_labels: true
    static_configs:
      - targets: ['otel-collector:8889']
```

`honor_labels: true` keeps the `job` and `instance` labels that the Collector sets from each Valkey node. Without it, Prometheus replaces them with the Collector's own target labels and renames the originals to `exported_job` and `exported_instance`.

4. Start the stack:

```bash
docker compose up -d
```

For this setup:

* **Valkey Admin** is at `http://localhost:8080`.
* The **Collector's Prometheus endpoint** is at `http://localhost:8889/metrics`.
* The **Prometheus UI** is at `http://localhost:9090`.
* **Grafana** is at `http://localhost:3000`, with the login `admin` / `admin`. Add Prometheus (`http://prometheus:9090`) as a data source.

5. Generate traffic so that the charts move:

```bash
docker exec -it valkey valkey-benchmark -q -n 1000000 -r 100000 -t set,get
```

The `-r 100000` option writes to random keys, so `valkey_db_keys` increases while the benchmark runs.

Try these queries in Prometheus or in a Grafana panel:

```text
# Memory use as a fraction of maxmemory
valkey_memory_used_bytes / valkey_memory_max_bytes

# Main thread CPU. A value near 1 means that the main thread is saturated.
sum without (cpu_mode) (rate(valkey_cpu_main_thread_time_seconds_total[1m]))

# Keys for each node, across all databases
sum by (instance) (valkey_db_keys)

# Memory fragmentation
valkey_memory_fragmentation_ratio
```

![Prometheus graph showing main thread CPU usage](prometheus-cpu-query.png)

The main thread query adds the `user` and `system` time, because together they are the CPU time of the thread. Each mode alone can stay below 1 while the thread is saturated.

![Grafana dashboard of sample queries](grafana-dashboard.png)

![[grafana-dashboard.png]]
The sample expressions can also work as an alert rule. For example, `valkey_memory_used_bytes / valkey_memory_max_bytes > 0.9` for 5 minutes warns you before Valkey reaches maxmemory. Note that an outage shows as a flat line, not a gap. When a collector cannot reach Valkey, it continues to export the last values and an alert on missing data does not fire. This comes from the OpenTelemetry JavaScript SDK ([opentelemetry-js#4096](https://github.com/open-telemetry/opentelemetry-js/issues/4096)).

This stack is a disposable local loop. Before you use it in production, add TLS, authentication, and persistence, and keep the ports on private networks.

## Limitations to know

* **An outage shows as a flat line, not a gap.** When a collector cannot reach Valkey, it continues to export the last values. An alert on missing data does not fire. This comes from the OpenTelemetry JavaScript SDK ([opentelemetry-js#4096](https://github.com/open-telemetry/opentelemetry-js/issues/4096)).
* **Replicas are not exported.** In Docker, Web, and Desktop mode, Valkey Admin starts collectors for primary nodes only.
* **Desktop exports only the connected node.**
* **No cluster id yet.** In Web mode, all collectors get the same `OTEL_RESOURCE_ATTRIBUTES`, so all clusters get the same `job` label. Each node still has its own `instance` label.
* **Connect each node with one Valkey user.** Two Valkey users on the same node start two collectors, which export the same series.

The [limitations section](https://valkey-admin.valkey.io/features/otel-export/#limitations) of the docs has the full list.

## What's next?

Valkey Admin 1.4 is available now:

```bash
docker pull valkey/valkey-admin:1.4.0
```

Start with the local stack in this post, then point `OTEL_EXPORTER_OTLP_ENDPOINT` at the Collector that your team already runs, and add the Valkey series to your existing dashboards and alerts.
