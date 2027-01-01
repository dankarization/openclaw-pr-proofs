# PR 236484: the documented shell command

Unmodified launcher from `ea8092742212` on Ubuntu 24.04, glibc 2.39, Node 24.22.1. `dist/entry.js` is a small stand-in for the Gateway, so this checks the variable and memory, not the full Gateway.

```text
openclaw.mjs gateway run                      MALLOC_ARENA_MAX=(none)  exit 0
MALLOC_ARENA_MAX=2 openclaw.mjs gateway run   MALLOC_ARENA_MAX=2       exit 0
```

16 workers allocate, free and go idle. Three alternating runs:

| Run | Idle RSS without | Idle RSS with 2 | Work time without | Work time with 2 |
|---|---:|---:|---:|---:|
| 1 | 1,995 MiB | 1,294 MiB | 2.1 s | 2.6 s |
| 2 | 2,055 MiB | 1,373 MiB | 2.1 s | 2.8 s |
| 3 | 2,082 MiB | 1,369 MiB | 2.1 s | 2.9 s |

The load does little besides allocating, so the slowdown is close to the worst case. To repeat, prepare `old/` as described in [the earlier run](../ff94baacc83/README.md) and start `NODE=/path/to/node bash shell.sh`.
