+++
title = "Migrating to Valkey from other key-value stores"
date = 2027-01-15
description = "Your clients can connect to Valkey after a configuration change, but your data might not come with them. Two checks tell you how to move your data and how much downtime to expect. (to reword/update)"
authors = ["dragosandriciuc"]

[taxonomies]
blog_type = ["How-to"]
draft = true

[extra]
featured = false
featured_image = "/assets/media/featured/random-01.webp"
+++

You run an application on a key-value server that speaks RESP, and you want to move it to Valkey.
Pointing the clients at a new address is the easy part.
Moving data is the harder part, a server that speaks the same protocol can still write a snapshot that Valkey 9.2 won't load, or refuse to let Valkey replicate from it.
In this post, I take a source server through two checks, replication first and snapshot second, because that order keeps downtime shortest, and fall back to a key-by-key copy if both fail.

<!-- Need to finish docs PR first, but this will deal with migrating to 9.2 -->
