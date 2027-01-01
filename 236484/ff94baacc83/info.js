import fs from "node:fs";
const env = fs.readFileSync("/proc/self/environ", "utf8").split("\0").find((x) => x.startsWith("MALLOC_ARENA_MAX="));
console.log(JSON.stringify({ pid: process.pid, MALLOC_ARENA_MAX: env?.split("=")[1] ?? null, execArgv: process.execArgv }));
process.on("SIGTERM", () => { console.log("got SIGTERM"); process.exit(0); });
setInterval(() => {}, 1000);
