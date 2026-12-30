# #192326: A2A only for programs on the Gateway host

A real Gateway built from [`3920c0c82be`](https://github.com/dankarization/openclaw/commit/3920c0c82be8f524777839cf7a98a6176ea0c618), listening on loopback with its own state, and two real local HTTP proxies. The same requests ran with the option on and with it unset.

| Request | `localIngressOnly: true` | Unset |
|---|---|---|
| Direct, both Agent Card paths | 200 | 200 |
| Direct, task request without a token / with a token | 401 / 200 | 401 / 200 |
| Direct, send a task | 200 | 200 |
| Trusted proxy, both Agent Card paths | **403** | 200 |
| Trusted proxy, task request without a token / with a token | **403 / 403** | 401 / 200 |
| Proxy that adds only an empty `X-Forwarded-Prefix`, same requests | **403** | as above |
| `/healthz` through either proxy | 200 | 200 |

Full output: [output.txt](output.txt). Script: [run.mjs](run.mjs). Run it from a built checkout.

Not covered by this run: a caller on another address, IPv6 and Tailscale.

Windows 11, Node 24.19.0.
