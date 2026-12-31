// Proof: attachments of different Signal senders stay apart, and a sandboxed agent finds an upload by its short name.
// Usage: node signal-sandbox.mjs --openclaw <openclaw.mjs> --out <dir> --sandbox-image <image> [--label name] [--baseline]
//
// One isolated Gateway talks to a stand-in signal-cli daemon and a scripted OpenAI Responses model, both on 127.0.0.1.
// Failure injection: an extra SQLite trigger is added to the TEMPORARY agent database right after the Gateway starts.
// The first turn then fails OpenClaw's own schema check, after the attachment is staged and before the turn is adopted,
// so the Signal ingress spool keeps the event and delivers it again. Removing the trigger lets the next delivery pass.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";

const arg = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const baseline = process.argv.includes("--baseline");
const entry = arg("openclaw") && path.resolve(arg("openclaw"));
const outDir = arg("out") && path.resolve(arg("out"));
const sandboxImage = arg("sandbox-image");
const label = arg("label") ?? (baseline ? "baseline" : "candidate");
if (!entry || !outDir || !sandboxImage || !fs.existsSync(entry)) {
  console.error("usage: node signal-sandbox.mjs --openclaw <openclaw.mjs> --out <dir> --sandbox-image <image> [--label name] [--baseline]");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const BOT_TOKEN = "unused";
const GATEWAY_TOKEN = randomBytes(24).toString("hex");
const ACCOUNT = "+15550000001";
const GROUP = "cHJvb2YtZ3JvdXA=";
const PEOPLE = {
  ann: { sourceNumber: "+15550000011", sourceUuid: "00000000-0000-4000-8000-000000000011", sourceName: "Ann" },
  bob: { sourceNumber: "+15550000012", sourceUuid: "00000000-0000-4000-8000-000000000012", sourceName: "Bob" },
};
const FAULT = "proof_injected_storage_failure";
const HARD_LIMIT_MS = 8 * 60_000;
const CONTAINER_PREFIX = `oc-proof-${randomBytes(4).toString("hex")}-`;

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oc-signal-")));
const stateDir = path.join(tmp, "state");
const homeDir = path.join(tmp, "home");
const workspace = path.join(tmp, "workspace");
const configPath = path.join(tmp, "openclaw.json");
for (const dir of [stateDir, homeDir, workspace]) fs.mkdirSync(dir, { recursive: true });

// ---- output ----------------------------------------------------------------
const packageRoot = path.basename(path.dirname(entry)) === "dist" ? path.dirname(path.dirname(entry)) : path.dirname(entry);
function redact(value) {
  let text = String(value);
  for (const [secret, name] of [[tmp, "<tmp>"], [packageRoot, "<openclaw>"], [os.homedir(), "<home>"], [BOT_TOKEN, "<bot-token>"], [GATEWAY_TOKEN, "<gateway-token>"]]) {
    for (const form of [secret, secret.replaceAll("\\", "/"), secret.replaceAll("\\", "\\\\")]) text = text.replaceAll(form, name);
  }
  text = text.replace(/(?:[A-Za-z]:[\\/]|file:\/\/\/|(?<![\w.<>:/-])\/(?=[\w.-]+\/))[^\s"'`)\]|]*/gu, "<path>");
  for (const secret of [os.userInfo().username, os.hostname()]) {
    if (secret.length > 2) text = text.replaceAll(secret, "<redacted>");
  }
  return text;
}
const started = Date.now();
const lines = [];
const events = [];
let gatewayExit;
const say = (text) => {
  const line = redact(`[${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s] ${text}`);
  lines.push(line);
  console.log(line);
};
const record = (event, fields = {}) => events.push({ t: Date.now() - started, event, ...fields });
const scenarios = {};
const checks = [];
function check(scenario, name, ok, detail) {
  const status = ok ? "PASS" : baseline ? "INFO" : "FAIL";
  checks.push({ scenario, name, status, detail });
  say(`${status} ${scenario}: ${name} (${detail})`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, probe, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (gatewayExit !== undefined) throw new Error(`gateway exited (${gatewayExit}) while waiting for ${what}`);
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// ---- synthetic files ---------------------------------------------------------
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (data) => (data.reduce((c, byte) => crcTable[(c ^ byte) & 255] ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;
function png(width, height, rgb) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: width }, () => Buffer.from(rgb)))]);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}
const pngSize = (data) => `${data.readUInt32BE(16)}x${data.readUInt32BE(20)}`;
const files = new Map();
const defineFile = (id, filename, contentType, bytes) => {
  files.set(id, { id, filename, contentType, bytes, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), downloads: 0 });
  return files.get(id);
};
const PHOTO = png(48, 24, [30, 160, 60]);

// ---- stand-in signal-cli daemon -------------------------------------------------
let streams = [];
let nextTimestamp = 1_790_000_000_000;
const sent = [];
const readJson = async (request) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
};
const signal = http.createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/api/v1/check") return response.writeHead(200).end();
    if (url.pathname === "/api/v1/events") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.write(":\n\n");
      streams.push(response);
      response.on("close", () => (streams = streams.filter((item) => item !== response)));
      return;
    }
    const rpc = await readJson(request);
    const reply = (result) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    };
    if (rpc.method === "version") return reply({ version: "0.14.0" });
    if (rpc.method === "getAttachment") {
      const file = files.get(rpc.params.id);
      file.downloads += 1;
      return reply({ data: file.bytes.toString("base64") });
    }
    if (rpc.method === "send") sent.push({ text: String(rpc.params.message ?? "") });
    return reply({ timestamp: ++nextTimestamp });
  })().catch((error) => {
    record("stand-in daemon error", { error: redact(error) });
    response.destroy();
  });
});
function sendToAgent(marker, person, timestamp, attachments, text) {
  const envelope = {
    ...PEOPLE[person],
    source: PEOPLE[person].sourceNumber,
    sourceDevice: 1,
    timestamp,
    dataMessage: {
      timestamp,
      message: `[case ${marker}] ${text}`,
      attachments: attachments.map(({ id, filename, contentType, size }) => ({ id, filename, contentType, size })),
      groupInfo: { groupId: GROUP, groupName: "Proof group", type: "DELIVER" },
    },
  };
  for (const stream of streams) stream.write(`event:receive\ndata:${JSON.stringify({ envelope, account: ACCOUNT })}\n\n`);
  record("message sent to the group", { case: marker, sender: person, timestamp, attachments: attachments.map((file) => file.filename) });
}

// ---- scripted model (OpenAI Responses) -------------------------------------------
const modelSaw = {};
let responses = 0;
function sse(response, payload) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  response.end(`${payload.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
}
const completed = (output) => ({ type: "response.completed", response: { id: `resp_${++responses}`, status: "completed", output: [output], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
function sseText(response, text) {
  const item = { type: "message", id: `msg_${++responses}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  sse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text },
    { type: "response.output_item.done", output_index: 0, item },
    completed(item),
  ]);
}
function sseTool(response, callId, name, args) {
  const item = { type: "function_call", id: `fc_${++responses}`, call_id: callId, name, arguments: JSON.stringify(args) };
  sse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    completed(item),
  ]);
}
const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("\n") : "");
const imagesIn = (value) => [...JSON.stringify(value ?? "").matchAll(/data:image\/png;base64,([A-Za-z0-9+/=]+)/gu)].map((match) => Buffer.from(match[1], "base64"));

const model = http.createServer((request, response) => {
  void (async () => {
    if (request.method !== "POST") {
      request.resume();
      return response.writeHead(404).end();
    }
    const input = (await readJson(request)).input ?? [];
    const at = input.findLastIndex((item) => item.role === "user" && /\[case \w+\]/u.test(textOf(item.content)));
    const text = at < 0 ? "" : textOf(input[at].content);
    const marker = [...text.matchAll(/\[case (\w+)\]/gu)].at(-1)?.[1];
    if (!marker) return sseText(response, "Ready.");
    const saw = (modelSaw[marker] ??= { requests: 0 });
    saw.requests += 1;
    if (marker.startsWith("W")) return sseText(response, `READY ${marker}`);
    saw.staged = [...text.matchAll(/media\/inbound\/openclaw-[^\s"'\]|)]+/gu)].map((match) => match[0]);
    const callId = `call_${marker}`;
    const result = input.findIndex((item) => item.type === "function_call_output" && item.call_id === callId);
    if (marker !== "BOX") return sseText(response, `DONE ${marker}`);
    if (result < 0) {
      return sseTool(response, callId, "view_image", { path: "file_upload" });
    }
    saw.toolOutput = redact(textOf(input[result].output)).slice(0, 400);
    saw.images = imagesIn(input.slice(result)).map((data) => ({ size: pngSize(data), sha256: createHash("sha256").update(data).digest("hex") }));
    sseText(response, `DONE ${marker}`);
  })().catch((error) => {
    record("fake model error", { error: redact(error) });
    response.destroy();
  });
});

// ---- disk and database observation -------------------------------------------------
function listFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((item) => (item.isDirectory() ? listFiles(path.join(dir, item.name)) : [path.join(dir, item.name)]));
}
const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const stagedFiles = (root) => listFiles(root).filter((file) => /[\\/]openclaw-staged-[^\\/]+[\\/]/u.test(file) && path.basename(file) !== ".gitignore");
const copyAliases = new Map();
const aliasOf = (file) => {
  if (!copyAliases.has(file)) copyAliases.set(file, `copy-${copyAliases.size + 1}`);
  return copyAliases.get(file);
};
const databases = new Map();
function databaseWith(table) {
  if (databases.has(table)) return databases.get(table);
  for (const file of listFiles(stateDir).filter((name) => name.endsWith(".sqlite"))) {
    let db;
    try {
      db = new DatabaseSync(file);
      db.exec("PRAGMA busy_timeout = 5000");
      if (db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
        databases.set(table, db);
        return db;
      }
      db.close();
    } catch {
      db?.close();
    }
  }
  return undefined;
}
function ingressRow(person, timestamp) {
  try {
    return databaseWith("channel_ingress_events")
      ?.prepare("SELECT status, attempts, last_error AS lastError FROM channel_ingress_events WHERE channel_id = 'signal' AND event_id LIKE ? AND event_id LIKE ?")
      .get(`%${PEOPLE[person].sourceUuid}%`, `%${timestamp}%`);
  } catch {
    return undefined;
  }
}
function setFault(on) {
  const db = databaseWith("session_pending_inputs");
  if (!db) throw new Error("this OpenClaw build has no session_pending_inputs table; the failure cannot be injected");
  db.exec(
    on
      ? `CREATE TRIGGER IF NOT EXISTS proof_fault BEFORE INSERT ON session_pending_inputs BEGIN SELECT RAISE(ABORT, '${FAULT}'); END`
      : "DROP TRIGGER IF EXISTS proof_fault",
  );
  record(on ? "storage failure injected" : "storage failure removed");
}
// ---- gateway ---------------------------------------------------------------------
let gateway;

let gatewayLog = "";
let faultsLogged = 0; // log chunks that name the injected error
const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
};
async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function startGateway() {
  const port = await freePort();
  gatewayExit = undefined;
  gatewayLog = "";
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        update: { checkOnStart: false },
        cron: { enabled: false },
        gateway: { mode: "local", auth: { mode: "token", token: GATEWAY_TOKEN }, controlUi: { enabled: false } },
        discovery: { mdns: { mode: "off" } },
        tools: { profile: "coding", fs: { workspaceOnly: true } },
        agents: {
          defaults: {
            workspace,
            model: "fixture/scripted",
            sandbox: { mode: "all", scope: "session", workspaceAccess: "none", docker: { image: sandboxImage, network: "none", containerPrefix: CONTAINER_PREFIX } },
            heartbeat: { every: "0m" },
          },
        },
        models: { providers: { fixture: { api: "openai-responses", apiKey: "synthetic-fixture-key", baseUrl: `http://127.0.0.1:${modelPort}/v1`, models: [{ id: "scripted", name: "Scripted model", input: ["text", "image"] }] } } },
        messages: { groupChat: { visibleReplies: "automatic" } },
        plugins: { allow: ["signal"], entries: { signal: { enabled: true } }, slots: { memory: "none" } },
        channels: {
          signal: {
            enabled: true,
            account: ACCOUNT,
            transport: { kind: "external-native", url: `http://127.0.0.1:${signalPort}` },
            groupPolicy: "open",
            groups: { "*": { requireMention: false } },
          },
        },
      },
      null,
      2,
    ),
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/_API_KEY$|^TELEGRAM|^SIGNAL|^DISCORD|^SLACK|^OPENCLAW_|^VITEST|^NODE_OPTIONS$/iu.test(key)),
  );
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = `${path.dirname(process.execPath)}${path.delimiter}${env[pathKey] ?? ""}`;
  Object.assign(env, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: path.join(homeDir, "appdata"),
    LOCALAPPDATA: path.join(homeDir, "localappdata"),
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    XDG_CACHE_HOME: path.join(homeDir, ".cache"),
    XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
    OPENCLAW_HOME: homeDir,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_NO_RESPAWN: "1",
    OPENCLAW_DISABLE_BONJOUR: "1",
  });
  gateway = spawn(process.execPath, [entry, "gateway", "--port", String(port), "--bind", "loopback", "--allow-unconfigured"], {
    cwd: homeDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const keep = (chunk) => {
    if (String(chunk).includes(FAULT)) faultsLogged += 1;
    gatewayLog = (gatewayLog + chunk).slice(-60_000);
  };
  gateway.stdout.on("data", keep);
  gateway.stderr.on("data", keep);
  gateway.on("error", (error) => (gatewayExit = String(error)));
  gateway.on("exit", (code, signal) => (gatewayExit = signal ?? code));
  await until("the Signal channel to connect", () => streams.length > 0, 150_000);
  say(`gateway connected to the stand-in daemon`);
  await until("the end of startup maintenance", () => /post-ready\.startup-maintenance [\d.]+ms/u.test(gatewayLog), 120_000);
  await sleep(3_000);
}
function killTree(force) {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(gateway.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-gateway.pid, force ? "SIGKILL" : "SIGTERM");
  } catch {}
}
async function stopGateway() {
  for (const db of databases.values()) db.close();
  databases.clear();
  if (gateway?.pid && gatewayExit === undefined) {
    killTree(false);
    for (let waited = 0; gatewayExit === undefined && waited < 15_000; waited += 100) await sleep(100);
    killTree(true);
  }
  streams = [];
}
let cleaning;
function cleanup() {
  return (cleaning ??= (async () => {
    await stopGateway();
    for (const server of [signal, model]) {
      server.closeAllConnections();
      server.close();
    }
    const containers = execFileSync("docker", ["ps", "-aq", "--filter", `name=^${CONTAINER_PREFIX}`], { encoding: "utf8" }).split("\n").filter(Boolean);
    if (containers.length) execFileSync("docker", ["rm", "-f", ...containers], { stdio: "ignore" });
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  })());
}

// ---- scenarios -------------------------------------------------------------------
// Sends one group message, failing it `failures` times before the model may answer.
async function runMessage(marker, person, timestamp, attachments, request, failures = 0) {
  const before = new Set(stagedFiles(tmp));
  const sentBefore = sent.length;
  const deliveries = [];
  const add = (outcome) => {
    const added = stagedFiles(tmp).filter((file) => !before.has(file));
    deliveries.push({ delivery: deliveries.length + 1, outcome, newCopies: added.length });
    say(`${marker} delivery ${deliveries.length} ${outcome}: new workspace copies=${added.length}`);
    return added;
  };
  if (failures) setFault(true);
  sendToAgent(marker, person, timestamp, attachments, request);
  for (let attempt = 1; attempt <= failures; attempt += 1) {
    const row = await until(`failed delivery ${attempt} of ${marker}`, () => {
      const current = ingressRow(person, timestamp);
      if (current?.status === "completed" || current?.status === "failed") throw new Error(`${marker}: the event became ${current.status} instead of being kept for retry`);
      return current?.status === "pending" && current.attempts >= attempt ? current : undefined;
    }, 90_000);
    add("failed");
    deliveries.at(-1).attempts = row.attempts;
  }
  if (failures) setFault(false);
  await until(`the reply for ${marker}`, () => sent.slice(sentBefore).some((item) => item.text.includes(`DONE ${marker}`) || item.text.includes("finish this reply")), 90_000);
  await until(`ingress completion of ${marker}`, () => ingressRow(person, timestamp)?.status === "completed");
  const added = add("accepted");
  scenarios[marker] = { sender: person, timestamp, attachments: attachments.map(({ filename, size }) => ({ filename, size })), deliveries, reply: sent.slice(sentBefore).at(-1).text };
  return { added, deliveries, saw: modelSaw[marker] };
}

async function restartGateway() {
  say("restarting the gateway");
  await stopGateway();
  await startGateway();
}

async function scenarioSenders() {
  const timestamp = 1_780_000_000_123;
  const ann = await runMessage("ANN", "ann", timestamp, [defineFile("annfile", "photo.png", "image/png", PHOTO)], "Keep this photo.");
  const annPath = ann.added[0];
  // The dispatch cache lives in memory. The staged copy and the Signal events outlive a restart.
  await restartGateway();
  const bob = await runMessage("BOB", "bob", timestamp, [defineFile("bobfile", "photo.png", "image/png", PHOTO)], "Keep this photo too.");
  const own = bob.added.length ? bob.added.map(aliasOf).join(", ") : "none";
  say(`Ann has ${aliasOf(annPath)}, files staged for Bob: ${own}`);
  say(`Bob's group reply: ${scenarios.BOB.reply}`);
  check("senders", "two group members with one timestamp and equal files get separate copies", bob.added.length > 0, `Ann ${aliasOf(annPath)}, Bob ${own}`);
  const intact = [annPath, ...bob.added].every((file) => sha256(file) === files.get("annfile").sha256);
  check("senders", "every copy has the uploaded bytes", intact, intact ? "sha256 matches the upload" : "a copy differs");
}

async function scenarioSandbox() {
  await restartGateway();
  const first = defineFile("first", "file_first.png", "image/png", png(40, 20, [200, 30, 30]));
  const second = defineFile("second", "file_upload.png", "image/png", png(64, 32, [30, 30, 200]));
  const run = await runMessage("BOX", "ann", 1_780_000_100_456, [first, second], "Look at the second picture.", 1);
  const got = run.saw.images.at(0);
  const names = run.saw.staged.map((file) => path.basename(file)).join(", ");
  say(`the agent was given ${names}`);
  check("sandbox", "both deliveries share one copy of each picture", run.deliveries.every((item) => item.newCopies === 2), `copies per delivery: ${run.deliveries.map((item) => item.newCopies).join(",")}`);
  check("sandbox", "view_image opens the second attachment as file_upload", got?.sha256 === second.sha256, got ? `returned the ${got.size} picture` : `tool result: ${run.saw.toolOutput}`);
  const annFiles = run.added.map((file) => [file, sha256(file)]);
  await restartGateway();
  const again = [defineFile("first2", "file_first.png", "image/png", first.bytes), defineFile("second2", "file_upload.png", "image/png", second.bytes)];
  const other = await runMessage("BOB2", "bob", 1_780_000_100_456, again, "Look at the second picture too.");
  say(`Ann's redelivered message has ${run.added.map(aliasOf).join(", ")}, Bob's message with the same timestamp added ${other.added.map(aliasOf).join(", ") || "none"}`);
  check("both", "after Ann's redelivery, Bob's equal pictures with the same timestamp get their own copies", other.added.length === 2 && annFiles.every(([file, hash]) => sha256(file) === hash), `${other.added.length} new copies`);
  scenarios.BOX.viewImage = { path: "file_upload", result: run.saw.toolOutput, images: run.saw.images };
  const boxes = execFileSync("docker", ["ps", "--filter", `name=^${CONTAINER_PREFIX}`, "--format", "{{.Image}}"], { encoding: "utf8" }).split("\n").filter(Boolean);
  scenarios.BOX.containers = boxes.length;
  say(`sandbox containers started by this run: ${boxes.length}`);
}

let failure;
let signalPort;
let modelPort;
let version;
try {
  version = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")).version;
} catch {}
const hardStop = setTimeout(() => {
  console.error("hard time limit reached");
  void cleanup().finally(() => process.exit(1));
}, HARD_LIMIT_MS);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => void cleanup().finally(() => process.exit(130)));
try {
  say(`label=${label} mode=${baseline ? "baseline" : "check"} openclaw=${version ?? "unknown"} node=${process.versions.node} platform=${process.platform}`);
  signalPort = await listen(signal);
  modelPort = await listen(model);
  await startGateway();
  await scenarioSenders();
  await scenarioSandbox();
} catch (error) {
  failure = redact(error?.stack ?? error);
  say(`FAIL run: ${redact(error?.message ?? error)}`);
  events.push({ event: "state at failure", modelSaw, sent, ingress: ["ann", "bob"].map((person) => ingressRow(person, "17")) });
} finally {
  clearTimeout(hardStop);
  await cleanup().catch((error) => {
    failure ??= redact(error);
    say(`FAIL cleanup: ${redact(error.message)}`);
  });
}
const failed = failure !== undefined || checks.some((item) => item.status === "FAIL");
const verdict = `overall: ${failed ? "FAIL" : "PASS"}${baseline ? " (baseline: INFO lines did not hold, they are reported only)" : ""}`;
lines.push(verdict);
console.log(verdict);
fs.writeFileSync(path.join(outDir, "output.txt"), `${lines.join("\n")}\n`);
fs.writeFileSync(
  path.join(outDir, "trace.json"),
  `${JSON.stringify(
    {
      baseline,
      openclawVersion: version,
      node: process.versions.node,
      platform: process.platform,
      failureInjection: "an extra trigger in the temporary agent database fails the schema check of the first turn after a start",
      checks,
      scenarios,
      events,
      error: failure,
      gatewayLogTail: failed ? redact(gatewayLog).split("\n").slice(-80) : undefined,
    },
    null,
    2,
  )}\n`,
);
process.exit(failed ? 1 : 0);
