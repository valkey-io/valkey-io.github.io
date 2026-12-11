+++
title = "Before you migrate to Valkey: does your data need to move?"
date = 2027-01-15
description = "Switching to Valkey doesn't mean your data has to come with you. Find out whether it needs to move, and what leaving it behind costs."
authors = ["dragosandriciuc"]
 
[taxonomies]
blog_type = ["How-to"]
draft = true

[extra]
featured = false
featured_image = "/assets/media/featured/random-01.webp"
+++
 
By default, Valkey 9.2.1 reads RDB (Valkey Database) snapshot format versions 1 to 11, plus the versions Valkey itself writes.
If the server you're leaving writes any other version, Valkey won't load its snapshot, and it can't replicate from it either.
Before you look for a way around a snapshot Valkey can't read, ask whether your data needs to move at all.
If that server is a cache in front of another database, and your application reloads data on a miss, an empty Valkey fills itself, at the cost of extra reads on that database until it does.

## Decide whether your data has to move

<!--Decide, give example, results, decision matrix as CTA?-->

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

<!--TODO, lab warm-up result (workload, time until the hit rate matched the source, extra reads on the backing database).-->

## Online vs offline

<!--Benefits, tests-->

### Tools

<!--Neutral, tests-->

### Size

<!--Possibly bundled with tools, or move up first size then tools-->

## CTA using decision matrix
