+++
title = "Keeping Valkey 9.2 Responsive Under Heavy Load"
date = 2026-11-30
description = "Valkey 9.2 processes cluster heartbeats and replication ahead of client commands. You can also reserve connection slots for your own admin connections, so you can still connect when normal clients reach their limit, as long as the server remains below maxclients."
authors = ["dragosandriciuc", "satheeshagowda"]
draft = true

[taxonomies]
blog_type = ["Technical Deep Dive"]

[extra]
featured = true
featured_image = "/assets/media/featured/random-03.webp"
+++

When your Valkey nodes are overwhelmed with client requests, responses slow down, and two other things suffer with them.
Cluster heartbeats and replication traffic need CPU time too, and monitoring tools may not be able to connect once the server reaches its client connection limit.
A healthy node can then be marked as failed and trigger a failover nobody needed, while operators can't get in to see what is going on.

Up to Valkey 9.1, the event loop treated every connection the same way.
Valkey 9.2 adds Quality of Service (QoS) in two parts.
The first works without any configuration: cluster bus, replication and slot migration connections are processed ahead of client traffic.
The second is opt-in: you reserve connection slots for the subnets your operators and monitoring connect from.

## What Valkey 9.2 prioritizes automatically

Valkey 9.2 marks the connections that keep the cluster healthy as high priority and handles their events before client commands.
Outbound cluster bus, replication and slot migration connections are marked when Valkey creates them.
Inbound ones are promoted when a replica sends [`SYNC`](https://valkey.io/commands/sync/) or [`PSYNC`](https://valkey.io/commands/psync/), or when a slot import starts.
Every other client connection stays at normal priority.

The high-priority sockets are kept in a second polling set, a separate `epoll` instance on Linux or `kqueue` on macOS and BSD.
That set is registered inside the main one, so traffic on any priority socket still wakes the event loop.

![Event loop processing order with priority events](/assets/media/pictures/event-loop-flow.svg)

The processing order lives in [`aeProcessEvents()`](https://github.com/valkey-io/valkey/blob/9.2.0-rc1/src/ae.c#L609-L630), shown here with the comments shortened:

```c
/* Always drain priority events before processing normal events. */
processed += aeProcessQoSEvents(eventLoop);

for (j = 0; j < numevents; j++) {
    int fd = eventLoop->fired[j].fd;
    if (fd == eventLoop->priority_fd) continue;   /* already processed above */
    aeFireFileEvent(eventLoop, fd, eventLoop->fired[j].mask);
    processed++;
    /* Every 4th event: drain priority events again if the interval has passed. */
    if ((j & AE_QOS_PREEMPT_CHECK_MASK) == 0)
        processed += aeProcessQoSEventsPreemptively(eventLoop);
}
```

Each cycle drains the priority events before any client event.
While Valkey works through a batch of client events, it checks every fourth event whether `priority-preemptive-poll-interval-us` (2000 µs by default) has passed, and if it has, drains the priority set again.
Setting `priority-preemptive-poll-interval-us` to `0` turns off the mid-batch check, but priority events are still drained first on every cycle.
On builds that use `select` or `evport`, Valkey cannot nest polling sets, so it runs without prioritization and logs this line at startup:

```text
QoS event prioritization not supported on <backend> multiplexer, falling back to standard event processing
```

### Check it on your nodes

Replication links are client connections, so they show up in [`CLIENT LIST`](https://valkey.io/commands/client-list/) with the new `H` flag.
The following examples come from a 6-node cluster (3 primaries, 3 replicas) running Valkey 9.2.0-rc1 in Docker on `epoll`.
On a primary with one replica:

```shell
valkey-cli CLIENT LIST FLAGS H
```

```text
id=5 addr=127.0.0.1:38888 laddr=127.0.0.1:6371 fd=23 name= age=43 idle=0 flags=SH capa= db=0 sub=0 psub=0 ssub=0 multi=-1 watch=0 qbuf=0 qbuf-free=0 argv-mem=0 multi-mem=0 rbs=1024 rbp=0 obl=0 oll=1 omem=20504 tot-mem=22168 events=r cmd=replconf user=default redir=-1 resp=2 lib-name= lib-ver= tot-net-in=2267 tot-net-out=83 tot-cmds=43
```

Cluster bus links aren't clients, so they don't appear in `CLIENT LIST`.
To see whether priority events are being processed, watch the new event loop fields in [`INFO`](https://valkey.io/commands/info/):

```shell
valkey-cli INFO stats | grep eventloop_priority
```

```text
eventloop_priority_cycles:331
eventloop_priority_duration_sum:17959
eventloop_priority_duration_cmd_sum:165
```

```shell
valkey-cli INFO debug | grep eventloop_priority
```

```text
eventloop_priority_duration_max:185
eventloop_priority_cmd_per_cycle_max:1
```

These counters move even with no client traffic, because cluster bus heartbeats go through the priority set.
`eventloop_priority_cycles` counts how many times Valkey drained priority events, and `eventloop_priority_duration_sum` is the total time it spent doing so, in microseconds.
`eventloop_priority_duration_cmd_sum` is the time spent running commands from priority clients, also in microseconds.
`INFO debug` adds the longest single drain and the most commands processed in one drain.

## Reserving connection slots for operators

Prioritizing heartbeats doesn't help your monitoring agent if the node refuses its connection.
`maxclients` applies to every client, so when application clients fill it, operators are locked out with them.

Valkey 9.2 adds two configs for this.
`priority-subnets` lists the IP addresses or Classless Inter-Domain Routing (CIDR) subnets your admin connections come from.
`maxclients-reserved` sets how many slots inside `maxclients` are reserved for them.

Valkey checks the source IP of every new connection against `priority-subnets` before it creates a client.
The check happens in [`hasMaxClientsLimitReached()`](https://github.com/valkey-io/valkey/blob/9.2.0-rc1/src/networking.c#L2043-L2065), simplified here:

```c
total = clients + cluster_connections;
if (total >= maxclients)  return true;   /* hard limit, applies to everyone */
if (is_prioritized)       return false;  /* from priority-subnets = admitted */

if (maxclients_reserved > 0 && priority_subnets_count > 0) {
    normal_limit = maxclients - maxclients_reserved;
    return (total - priority_clients) >= normal_limit;
}
return false;
```

Normal clients can use at most `maxclients` minus `maxclients-reserved` slots, while clients from `priority-subnets` can connect up to `maxclients`.
The reservation only takes effect when both configs are set.
It is a minimum for admin connections, not a cap: if admin connections go past it and fill the node, normal clients are refused by the hard limit.
Clients from `priority-subnets` also get the event loop priority from the previous section, so list only operator and monitoring hosts there, not application servers.

In `valkey.conf`:

```text
maxclients 10000
priority-subnets "10.20.0.0/24"
maxclients-reserved 128
```

You can change both configs at runtime with [`CONFIG SET`](https://valkey.io/commands/config-set/).
Raising `maxclients-reserved` doesn't disconnect anyone; new normal clients are refused until enough existing ones disconnect.

### Try the reservation on one machine

You need two source addresses: one in `priority-subnets` and one outside it.
On a Linux test machine, you can use loopback as the admin address and the machine's LAN address as the application one.
Start a node with six slots and reserve two:

```shell
valkey-server --port 6379 --protected-mode no --daemonize yes \
  --maxclients 6 --maxclients-reserved 2 --priority-subnets "127.0.0.1/32"
LAN_IP=$(hostname -I | awk '{print $1}')
```

`--protected-mode no` lets the LAN address connect without a password, so use it only on a test machine.
Fill the four normal slots with blocking clients, then try a fifth:

```shell
for i in 1 2 3 4; do valkey-cli -h "$LAN_IP" BLPOP demo 0 & done
until [ "$(valkey-cli -h 127.0.0.1 INFO clients | awk -F: '/^blocked_clients:/ {gsub(/\r/, "", $2); print $2}')" -ge 4 ]; do sleep 0.1; done
valkey-cli -h "$LAN_IP" PING
```

```text
ERR max number of clients reached
```

The admin connection from loopback still gets in:

```shell
valkey-cli -h 127.0.0.1 INFO clients | grep -E 'connected_(priority_)?clients'
```

```text
connected_clients:5
connected_priority_clients:1
```

```shell
valkey-cli -h 127.0.0.1 INFO stats | grep -E 'rejected_(priority_)?connections'
```

```text
rejected_connections:1
rejected_priority_connections:0
```

`rejected_priority_connections` only counts admin connections refused by the hard `maxclients` limit, so it stays at 0 here.

This work was written by [Satheesha Gowda](https://github.com/satheeshaGowda) and [Jim Brunner](https://github.com/JimB123).

## Try it on Valkey 9.2

Install [Valkey 9.2](https://valkey.io/download/) on a test node, set `priority-subnets` to the subnet your monitoring runs from, and watch `connected_priority_clients` and the `eventloop_priority_*` fields under your normal load.
If the numbers don't match what you expect, [open an issue](https://github.com/valkey-io/valkey/issues) with your configuration and `INFO` output.
