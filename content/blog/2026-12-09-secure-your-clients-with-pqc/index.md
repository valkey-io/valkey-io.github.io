+++
title = "Secure your Valkey clients with Post Quantum Cryptography"
description = "Valkey already supports hybrid post-quantum key exchange when it runs on OpenSSL 3.5 or later with TLS 1.3. Learn how to check if your server and clients are ready."
date = 2026-12-09
authors = ["madolson"]
draft = true

[taxonomies]
blog_type = ["How-to"]

[extra]
featured = false
featured_image = "/blog/secure-your-clients-with-pqc/images/banner.webp"
og_image = "/blog/secure-your-clients-with-pqc/images/og.webp"
+++

"Harvest now, decrypt later" is an attack where a malicious actor records your encrypted network traffic today and saves it until the encryption can be broken.
For a cache, that traffic often includes session tokens and personal data that may need to stay private for years.
Recent AI discoveries in cryptography suggest "later" may come sooner than expected, which is why security agencies and major tech companies are urging a faster move to post-quantum cryptography (PQC).
The good news is that Valkey supports being configured with these new algorithms, they're cheap to enable, and if you're running the latest versions you might already be using it.

In this post I'll walk you through these new standards and which software versions you need to support them, show you how to require post-quantum key exchange with the new `tls-groups` configuration, and change it at runtime without disconnecting your existing clients.

## Introduction to hybrid post-quantum key exchange algorithms

Every TLS connection starts with a key exchange.
Before the client sends a single Valkey command, the client and the Valkey server have to agree on a shared secret to encrypt the data back and forth.
The key exchange I recommend, `X25519MLKEM768`, combines [ML-KEM](https://csrc.nist.gov/pubs/fips/203/final) with elliptic curve Diffie-Hellman (ECDH).
`X25519` is a classical algorithm, based on elliptic curve cryptography which has been the backbone of the internet.
`MLKEM768` is a PQC algorithm, based on a lattice problem, which has no known quantum attacks.
Both contribute to the shared secret, so the key exchange stays secure as long as either one stays secure.

Key exchange is the part to fix first because breaking the key exchange is enough to decrypt recorded traffic.
The key exchange also relies on certificate signing that likely uses this old cryptography.
Your certificates don't need to change yet though.
A certificate proves the server's identity: the server signs the handshake with the certificate's private key, and the client checks that signature while the connection is set up.
If a quantum computer breaks that key someday, an attacker could impersonate your server on new connections, but still couldn't decrypt traffic recorded before then.
So certificates can move to post-quantum signatures later, while key exchange needs to move now.
The symmetric ciphers that encrypt your Valkey traffic stay the same too.

## Valkey supports PQC on OpenSSL 3.5

Valkey relies on [OpenSSL](https://openssl-library.org/) for its post-quantum implementation.
OpenSSL 3.5 was the first release to support ML-KEM, and its default group list prefers `X25519MLKEM768`.
If you run Valkey with the defaults on OpenSSL 3.5 or later, that preference already applies to your server.

Valkey uses the OpenSSL library from your OS distribution, or the one bundled in the container image.
Every official Valkey container image, from 7.2 through unstable, ships OpenSSL 3.5, so servers running those images already have ML-KEM support.
OpenSSL 3.0 is common on long-term support distributions, including Debian 12.
A server using OpenSSL 3.0 cannot negotiate ML-KEM, even when the client offers it.
To fix that, move to an OS release that ships OpenSSL 3.5, such as Debian 13, or to an official Valkey container image.

## Check what algorithms your server supports

From an OpenSSL 3.5 client, use `openssl s_client` to connect to your server and offer only the hybrid group.
Substitute your server's address and TLS port if you're checking another host.

```bash
VALKEY_HOST=127.0.0.1
VALKEY_PORT=6379
openssl s_client -connect $VALKEY_HOST:$VALKEY_PORT \
-tls1_3 \
-groups X25519MLKEM768 \
</dev/null 2>&1 | grep -i negotiated
```

On success, the client prints this line.

```text
Negotiated TLS1.3 group: X25519MLKEM768
```

If the server cannot negotiate the group, the client shows `<NULL>` for the negotiated group.
In that case, check two things.

First, ML-KEM groups need TLS 1.3, so check which protocols your Valkey server allows.

```text
CONFIG GET tls-protocols
```

An empty value means the default, which allows TLS 1.2 and TLS 1.3.
If you set `tls-protocols` to a list that excludes `TLSv1.3`, you have turned off post-quantum key exchange on that server even if both ends of the connection use OpenSSL 3.5.

Second, check the OpenSSL version and configuration your server uses.
It needs OpenSSL 3.5 or later, as described in the previous section.
If its OpenSSL configuration file sets `Groups`, the list must include `X25519MLKEM768`.

## Require post-quantum key exchange

To require hybrid key exchange, set `tls-groups` to a list with a single entry and limit `tls-protocols` to TLS 1.3.
`tls-groups` is new in Valkey 9.2.2, and it takes the same list format as OpenSSL's `Groups` setting.

```text
tls-protocols "TLSv1.3"
tls-groups X25519MLKEM768
```

`tls-protocols` is important because TLS 1.2 handshakes don't use the group list.
Without it, a TLS 1.2 client can still connect with classical key exchange, for example `DHE-RSA-AES256-GCM-SHA384`, and nothing is logged.
With only TLS 1.3 and the hybrid group available, the server refuses a classical-only client during the handshake.

The group list applies to the whole Valkey server process, including the connections it makes to other Valkey servers.
If you require hybrid key exchange, peers on replication connections and the cluster bus must support it too.

### Requiring PQC in older Valkey versions

Valkey versions without `tls-groups` leave the choice of groups to OpenSSL.
On those versions, put `Groups = X25519MLKEM768` in an OpenSSL configuration file as shown below.
Then start Valkey with `OPENSSL_CONF` pointing at that file.
Valkey loads the OpenSSL configuration at startup, so a change to the file takes effect when you restart Valkey.
The file replaces your system OpenSSL configuration for the Valkey process, so copy in any settings you rely on from your distribution's `openssl.cnf`.

```text
openssl_conf = openssl_init

[openssl_init]
ssl_conf = ssl_module

[ssl_module]
system_default = tls_defaults

[tls_defaults]
Groups = X25519MLKEM768
```

```bash
OPENSSL_CONF=/path/to/openssl-pq.cnf valkey-server /path/to/valkey.conf
```

Set `tls-protocols "TLSv1.3"` in `valkey.conf` as well, for the same TLS 1.2 reason.

## Testing your client configuration at runtime

Because `tls-protocols` and `tls-groups` can be changed at runtime, you can test requiring hybrid key exchange on a live server and switch back if a client can't connect.
Start with one server and require the hybrid group:

```text
CONFIG SET tls-protocols TLSv1.3 tls-groups X25519MLKEM768
```

Open connections continue to work while new connections must negotiate the hybrid group.

Valkey logs each client it refuses, with the client's address:

```text
# Error accepting a client connection: error:0A000065:SSL routines::no suitable key share (addr=10.0.1.23:50798 laddr=10.0.1.5:6379)
```

A client that only speaks TLS 1.2 shows up as `unsupported protocol` instead.

If either line shows up, set the defaults back and use the address to find the client that still needs ML-KEM support:

```text
CONFIG SET tls-protocols "" tls-groups ""
```

A client is only tested when it opens a new connection, so leave the setting in place long enough for your clients to reconnect.
Once the log stays clean, make it permanent by adding `tls-protocols "TLSv1.3"` and `tls-groups X25519MLKEM768` to `valkey.conf`.

## Performance cost of PQC

In my OpenSSL 3.5 benchmark, a full TLS 1.3 handshake with hybrid key exchange took about 4% to 25% more server CPU time (40 to 60 microseconds) and exchanged about 2.3 KB more data.
The table shows server CPU time per handshake, with the client and server on the same host.

| Instance                | Certificate | X25519  | X25519MLKEM768 | Added  | Increase |
| ----------------------- | ----------- | ------- | -------------- | ------ | -------- |
| c7i.2xlarge (Intel)     | RSA-2048    | 522 µs  | 572 µs         | +50 µs | +10%     |
| c7i.2xlarge (Intel)     | ECDSA P-256 | 232 µs  | 290 µs         | +58 µs | +25%     |
| c8g.2xlarge (Graviton4) | RSA-2048    | 1041 µs | 1082 µs        | +41 µs | +4%      |
| c8g.2xlarge (Graviton4) | ECDSA P-256 | 218 µs  | 259 µs         | +41 µs | +19%     |

The CPU time increase is during the starting handshake only and Valkey connections are typically long-lived, so the impact is minimal.

## What to do next

You should confirm that all your Valkey servers negotiate `X25519MLKEM768` and allow TLS 1.3, then move any server still on OpenSSL 3.0 to OpenSSL 3.5 or an official Valkey container image.
`tls-groups` ships in Valkey 9.2.2, so get it from the [download page](/download/) when it's released.
Until then, use the `OPENSSL_CONF` method from [Requiring PQC in older Valkey versions](#requiring-pqc-in-older-valkey-versions).
To test your clients, run `CONFIG SET tls-protocols TLSv1.3 tls-groups X25519MLKEM768` on one live server and watch the log while clients reconnect, using any refused client's address to find what still needs ML-KEM support.
Once the log stays clean, add `tls-protocols "TLSv1.3"` and `tls-groups X25519MLKEM768` to `valkey.conf` to make the settings permanent.
