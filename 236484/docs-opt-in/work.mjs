// Gateway-like native allocation workload: many workers, bursts, then idle.
import { Worker, isMainThread, parentPort, threadId } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";

const WORKERS = Number(process.env.LAB_WORKERS ?? 45);
const LIVE = Number(process.env.LAB_LIVE ?? WORKERS); // concurrent workers
const ACTIVE = Number(process.env.LAB_ACTIVE ?? 6);
const JS = Number(process.env.LAB_JS ?? 0);
const DOC = JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ id: i, name: "item" + i, tags: ["a", "b", i] })));
const ROUNDS = Number(process.env.LAB_ROUNDS ?? 60);

if (!isMainThread) {
  let s = (threadId * 2654435761) >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const db = new DatabaseSync(":memory:");
  db.exec("create table t(id integer primary key, body text, b blob)");
  const ins = db.prepare("insert into t(body,b) values(?,?)");
  const sel = db.prepare("select id,body,b from t where id>? limit 200");
  const kept = [];
  const text = "lorem ipsum dolor ".repeat(400);
  parentPort.on("message", (m) => {
    if (m === "gc") { globalThis.gc?.(); parentPort.postMessage("gc"); return; }
    const t0 = performance.now();
    for (let r = 0; r < m.rounds; r++) {
      const burst = [];
      for (let i = 0; i < 400; i++) {
        const n = rnd() < 0.85 ? 512 + ((rnd() * 24000) | 0) : 32768 + ((rnd() * 90000) | 0);
        const b = Buffer.allocUnsafeSlow(n); b.fill(i & 255); burst.push(b);
      }
      // A few small long-lived allocations land between the short-lived ones.
      for (let i = 0; i < 2; i++) kept.push(burst[(rnd() * burst.length) | 0]);
      if (kept.length > 60) kept.splice(0, kept.length - 60);
      db.exec("begin");
      for (let i = 0; i < 40; i++) ins.run(text.slice(0, 500 + ((rnd() * 6000) | 0)), burst[i]);
      db.exec("commit");
      if (r % 5 === 4) db.exec("delete from t where id % 20 <> 0");
      sel.all(0);
      zlib.gunzipSync(zlib.gzipSync(text.repeat(4), { level: 1 }));
    }
    // Optional JavaScript work, so allocation is not the only thing on the CPU.
    for (let i = 0; i < JS * m.rounds; i++) JSON.parse(DOC).length;
    parentPort.postMessage({ ms: performance.now() - t0 });
  });
} else {
  const mem = () => {
    const roll = readFileSync("/proc/self/smaps_rollup", "utf8");
    const kb = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(roll)[1]) / 1024;
    // Secondary glibc arenas: anonymous maps that start on a 64 MiB boundary.
    let arenas = 0, arenaRss = 0, cur = false;
    for (const l of readFileSync("/proc/self/smaps", "utf8").split("\n")) {
      const h = /^([0-9a-f]+)-([0-9a-f]+) (\S+) \S+ \S+ (\d+)\s*(.*)$/.exec(l);
      if (h) {
        const a = BigInt("0x" + h[1]), size = BigInt("0x" + h[2]) - a;
        cur = h[3] === "rw-p" && h[4] === "0" && !h[5] && a % 67108864n === 0n && size <= 67108864n;
        if (cur) arenas++;
      } else if (cur && l.startsWith("Rss:")) arenaRss += Number(l.match(/\d+/)[0]) / 1024;
    }
    return { rss: Math.round(kb("Rss")), arenas, arenaRss: Math.round(arenaRss), v8: Math.round(process.memoryUsage().heapTotal / 1048576) };
  };
  const mk = () => new Worker(new URL(import.meta.url));
  const ask = (w, m) => new Promise((ok, no) => { w.once("message", ok); w.once("error", no); w.postMessage(m); });
  const out = { arena: process.env.MALLOC_ARENA_MAX ?? null, trim: process.env.MALLOC_TRIM_THRESHOLD_ ?? null, js: JS, live: LIVE, active: ACTIVE, recycle: !!process.env.LAB_RECYCLE };
  const ws = Array.from({ length: LIVE }, mk);
  const t0 = performance.now();
  const lat = [];
  const BURSTS = 6, per = Math.ceil(ROUNDS / BURSTS);
  for (let b = 0; b < BURSTS; b++) {
    // Rotate work so only LAB_ACTIVE workers are busy at the same moment.
    const queue = [...ws];
    await Promise.all(Array.from({ length: ACTIVE }, async () => {
      for (let w; (w = queue.shift());) lat.push((await ask(w, { rounds: per })).ms);
    }));
    if (process.env.LAB_RECYCLE) for (let i = 0; i < ws.length; i++) { await ws[i].terminate(); ws[i] = mk(); }
  }
  out.wallMs = Math.round(performance.now() - t0);
  lat.sort((a, b) => a - b); out.p95 = Math.round(lat[(lat.length * 0.95) | 0]);
  out.load = mem();
  out.peak = Math.round(Number(/VmHWM:\s+(\d+)/.exec(readFileSync("/proc/self/status", "utf8"))[1]) / 1024);
  for (const w of ws) await ask(w, "gc");
  globalThis.gc?.();
  await sleep(Number(process.env.LAB_IDLE ?? 15000));
  out.idle = mem();
  if (process.env.LAB_TRIM_SIGNAL) { process.kill(process.pid, "SIGUSR2"); await sleep(3000); out.trimmed = mem(); }
  if (process.env.LAB_EXIT) { for (const w of ws) await w.terminate(); await sleep(2000); out.exited = mem(); }
  console.log(JSON.stringify(out)); process.exit(0);
}
