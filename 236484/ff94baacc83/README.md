# PR 236484: memory arena limit for directly started Gateways

Tested commit: `ff94baacc8351fdcc45efc2db4ec84fa6d98c991`. "Before" is its merge base, `ea8092742212`.

Host: Ubuntu 24.04, glibc 2.39, systemd 255, Node 24.22.1, 6 CPU threads, 8 GB RAM. Each row starts the real `openclaw.mjs gateway run` from a systemd user service that does not set `MALLOC_ARENA_MAX`. `dist/entry.js` is a small stand-in for the Gateway, so this checks the start and the memory setting, not the full Gateway.

## The start

```text
before          MainPID=2129050  process pid=2129050  MALLOC_ARENA_MAX=(none)
after           MainPID=2129099  process pid=2129099  MALLOC_ARENA_MAX=2
after, unit =4  MainPID=2129174  process pid=2129174  MALLOC_ARENA_MAX=4
```

The restart keeps the PID systemd knows and the Node flag `--max-old-space-size=512`. `systemctl stop` reaches the process, and every service ended with `result=success`.

## Memory after the work is done

16 workers allocate, free and go idle. Three alternating runs, RSS in MiB:

| Run | Before | After |
|---|---:|---:|
| 1 | 1,938 | 1,303 |
| 2 | 2,055 | 1,331 |
| 3 | 2,027 | 1,322 |

Arenas in use: 43 to 45 before, 12 to 15 after.

To repeat: put the `.mjs` files from the repository root of each commit into `old/` and `new/`, add a `package.json` with `"type": "module"` and an empty `dist/`, then run `NODE=/path/to/node bash run.sh`.
