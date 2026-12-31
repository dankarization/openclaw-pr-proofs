// Proof: a redelivered channel message reuses the attachment copy it already staged in the workspace.
// Usage: node redelivery.mjs --openclaw <dist/index.js | openclaw.mjs> --out <dir> [--label name] [--baseline]
//
// One isolated Gateway talks to a fake Telegram Bot API and a scripted OpenAI Responses model, both on 127.0.0.1.
// Failure injection: a SQLite trigger in the TEMPORARY agent database rejects the insert into
// session_pending_inputs. That write happens after the attachment is staged and before the turn is adopted,
// so the Telegram ingress spool keeps the update and delivers it again (backoff 1s, 2s, 4s, 8s).
// A model error happens after adoption and does not redeliver (scenario D records that).
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const arg = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const baseline = process.argv.includes("--baseline");
const entry = arg("openclaw") && path.resolve(arg("openclaw"));
const outDir = arg("out") && path.resolve(arg("out"));
const label = arg("label") ?? (baseline ? "baseline" : "candidate");
if (!entry || !outDir || !fs.existsSync(entry)) {
  console.error("usage: node redelivery.mjs --openclaw <dist/index.js | openclaw.mjs> --out <dir> [--label name] [--baseline]");
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const BIG_BYTES = 120 * 1024 * 1024;
const BOT_TOKEN = `4242:${randomBytes(18).toString("hex")}`;
const GATEWAY_TOKEN = randomBytes(24).toString("hex");
const CHAT = { id: 1001, type: "private", first_name: "Tester" };
const FAULT = "proof_injected_storage_failure";
const HARD_LIMIT_MS = 8 * 60_000;

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oc-redelivery-")));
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
const say = (text) => {
  const line = redact(`[${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s] ${text}`);
  lines.push(line);
  console.log(line);
};
const record = (event, fields = {}) => events.push({ t: Date.now() - started, event, ...fields });
const scenarios = {};
const checks = [];
function check(scenario, name, ok, detail, { copyCount = false } = {}) {
  const status = ok ? "PASS" : copyCount && baseline ? "INFO" : "FAIL";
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
// First line is text, the rest is a deterministic binary pattern, produced 1 MiB at a time.
function* bigChunks(tag) {
  const head = Buffer.from(`PROOF-${tag} first line of the synthetic document\n`);
  let seed = createHash("sha256").update(tag).digest();
  const block = Buffer.alloc(1024 * 1024);
  for (let at = 0; at < block.length; at += seed.length) {
    seed = createHash("sha256").update(seed).digest();
    seed.copy(block, at);
  }
  for (let offset = 0; offset < BIG_BYTES; offset += block.length) {
    const chunk = Buffer.from(block);
    chunk.writeUInt32BE(offset, chunk.length - 4);
    if (offset === 0) {
      chunk[head.length] = 0;
      head.copy(chunk);
    }
    yield chunk;
  }
}
const NOTES = Buffer.from("Shopping list\n- apples\n- pears\n");
const files = new Map();
function defineFile(fileId, name, mime, tag) {
  const chunks = tag ? () => bigChunks(tag) : () => [NOTES];
  const hash = createHash("sha256");
  let size = 0;
  for (const chunk of chunks()) {
    hash.update(chunk);
    size += chunk.length;
  }
  files.set(fileId, { fileId, name, mime, size, sha256: hash.digest("hex"), chunks, getFile: 0, downloads: 0 });
  return files.get(fileId);
}

// ---- fake Telegram Bot API ----------------------------------------------------
let updates = [];
let nextUpdateId = 5000;
let nextMessageId = 100;
let polls = 0;
let waiters = [];
const sent = [];
const bot = { id: 4242, is_bot: true, first_name: "Proof bot", username: "proof_redelivery_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

async function readRequest(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const type = request.headers["content-type"] ?? "";
  if (type.includes("application/json")) return JSON.parse(body.toString("utf8") || "{}");
  if (type.includes("multipart/form-data")) {
    const form = await new Response(body, { headers: { "content-type": type } }).formData();
    return Object.fromEntries(form.entries());
  }
  return Object.fromEntries(new URLSearchParams(body.toString("utf8")));
}

const telegram = http.createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url, "http://127.0.0.1");
    const download = /^\/file\/bot[^/]+\/documents\/([\w-]+)$/u.exec(url.pathname);
    if (download) {
      const file = files.get(download[1]);
      if (!file) return response.writeHead(404).end();
      file.downloads += 1;
      response.writeHead(200, { "content-type": file.mime, "content-length": file.size });
      for (const chunk of file.chunks()) {
        if (response.destroyed) return;
        if (!response.write(chunk)) {
          await new Promise((resolve) => {
            const done = () => {
              response.off("drain", done);
              response.off("close", done);
              resolve();
            };
            response.on("drain", done);
            response.on("close", done);
          });
        }
      }
      return response.end();
    }
    const method = url.pathname.split("/").at(-1);
    const params = { ...Object.fromEntries(url.searchParams), ...(await readRequest(request)) };
    const reply = (result) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, result }));
    };
    if (method === "getMe") return reply(bot);
    if (method === "getUpdates") {
      polls += 1;
      const offset = Number(params.offset ?? 0);
      if (offset > 0) updates = updates.filter((update) => update.update_id >= offset);
      const deadline = Date.now() + Math.min(Number(params.timeout ?? 0), 20) * 1000;
      while (!updates.length && Date.now() < deadline && !response.destroyed) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 500);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      return reply(updates);
    }
    if (method === "getFile") {
      const file = files.get(params.file_id);
      if (!file) return reply(true);
      file.getFile += 1;
      return reply({ file_id: file.fileId, file_unique_id: `u-${file.fileId}`, file_size: file.size, file_path: `documents/${file.fileId}` });
    }
    if (method === "sendMessage" || method === "editMessageText" || method === "sendRichMessage") {
      const text = String(params.text ?? params.rich_message ?? "");
      sent.push({ method, text });
      return reply({ message_id: Number(params.message_id) || ++nextMessageId, date: Math.floor(Date.now() / 1000), chat: CHAT, from: bot, text });
    }
    return reply(true);
  })().catch((error) => {
    record("fake telegram error", { error: redact(error) });
    response.destroy();
  });
});

function sendToBot(marker, file, text) {
  const update_id = ++nextUpdateId;
  updates.push({
    update_id,
    message: {
      message_id: ++nextMessageId,
      date: Math.floor(Date.now() / 1000),
      chat: CHAT,
      from: { id: CHAT.id, is_bot: false, first_name: CHAT.first_name },
      ...(file
        ? { caption: `[case ${marker}] ${text}`, document: { file_id: file.fileId, file_unique_id: `u-${file.fileId}`, file_name: file.name, mime_type: file.mime, file_size: file.size } }
        : { text: `[case ${marker}] ${text}` }),
    },
  });
  for (const wake of waiters.splice(0)) wake();
  record("message sent to bot", { case: marker, update: update_id, attachment: file?.name });
  return update_id;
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

const model = http.createServer((request, response) => {
  void (async () => {
    if (request.method !== "POST") {
      request.resume();
      return response.writeHead(404).end();
    }
    const input = (await readRequest(request)).input ?? [];
    const asked = input.findLast((item) => item.role === "user" && /\[case \w+\]/u.test(textOf(item.content)));
    const text = asked ? textOf(asked.content) : "";
    const marker = [...text.matchAll(/\[case (\w+)\]/gu)].at(-1)?.[1];
    if (!marker) return sseText(response, "Ready.");
    const saw = (modelSaw[marker] ??= { requests: 0 });
    saw.requests += 1;
    if (marker === "D") {
      response.writeHead(400, { "content-type": "application/json" });
      return response.end(JSON.stringify({ error: { type: "invalid_request_error", message: "scripted model failure" } }));
    }
    if (marker === "W") return sseText(response, "Ready.");
    // Relative to the workspace, so it is usable by tools and safe to print.
    const staged = /media[\\/]inbound[\\/]openclaw-[^\s"'\]|)]+/u.exec(text)?.[0]?.replaceAll("\\", "/");
    saw.staged = staged;
    const callId = `call_${marker}`;
    const result = input.find((item) => item.type === "function_call_output" && item.call_id === callId);
    if (!staged) return sseText(response, `NO-STAGED-PATH ${marker}`);
    if (!result) {
      if (marker === "C1") return sseText(response, `SAVED ${marker}`);
      if (marker === "C2") return sseTool(response, callId, "write", { path: staged, content: "Edited by the second turn.\n" });
      return sseTool(response, callId, "exec", { command: `node probe.mjs "${staged}"` });
    }
    saw.toolOutput = textOf(result.output);
    if (marker === "C2") return sseText(response, "EDITED C2");
    const proof = /PROBE first=\[([^\]]*)\] bytes=(\d+)/u.exec(saw.toolOutput);
    sseText(response, proof ? `PROOF ${marker}: first line "${proof[1]}", ${proof[2]} bytes` : `TOOL-FAILED ${marker}`);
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
const sizeOf = (file) => {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
};
const storeFiles = () => listFiles(path.join(stateDir, "media", "inbound"));
const stagedRoot = path.join(workspace, "media", "inbound");
const stagedFiles = () =>
  listFiles(stagedRoot).filter((file) => path.relative(stagedRoot, file).startsWith("openclaw-") && path.basename(file) !== ".gitignore");
const copyAliases = new Map();
const relative = (file) => path.relative(workspace, file).replaceAll("\\", "/");
const aliasOf = (rel) => {
  if (!rel) return undefined;
  if (!copyAliases.has(rel)) copyAliases.set(rel, `copy-${copyAliases.size + 1}`);
  return copyAliases.get(rel);
};
function sha256(file) {
  const hash = createHash("sha256");
  const handle = fs.openSync(file, "r");
  const buffer = Buffer.alloc(1024 * 1024);
  for (let read; (read = fs.readSync(handle, buffer)) > 0; ) hash.update(buffer.subarray(0, read));
  fs.closeSync(handle);
  return hash.digest("hex");
}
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
function ingressRow(updateId) {
  try {
    return databaseWith("channel_ingress_events")
      ?.prepare("SELECT status, attempts, last_error AS lastError FROM channel_ingress_events WHERE channel_id = 'telegram' AND CAST(event_id AS INTEGER) = ?")
      .get(updateId);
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
let gatewayExit;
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
async function startGateway(telegramPort, modelPort) {
  const port = await freePort();
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        update: { checkOnStart: false },
        cron: { enabled: false },
        gateway: { mode: "local", auth: { mode: "token", token: GATEWAY_TOKEN }, controlUi: { enabled: false } },
        discovery: { mdns: { mode: "off" } },
        tools: { profile: "coding", fs: { workspaceOnly: true }, exec: { security: "full", ask: "off" } },
        agents: { defaults: { workspace, model: "fixture/scripted", mediaMaxMb: 200, sandbox: { mode: "off" }, heartbeat: { every: "0m" } } },
        models: { providers: { fixture: { api: "openai-responses", apiKey: "synthetic-fixture-key", baseUrl: `http://127.0.0.1:${modelPort}/v1`, models: [{ id: "scripted", name: "Scripted model" }] } } },
        plugins: { allow: ["telegram"], entries: { telegram: { enabled: true } }, slots: { memory: "none" } },
        channels: {
          telegram: {
            enabled: true,
            botToken: BOT_TOKEN,
            apiRoot: `http://127.0.0.1:${telegramPort}`,
            dmPolicy: "open",
            allowFrom: ["*"],
            mediaMaxMb: 200,
            streaming: { mode: "off" },
            network: { dangerouslyAllowPrivateNetwork: true },
          },
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(workspace, "probe.mjs"),
    [
      'import fs from "node:fs";',
      "const handle = fs.openSync(process.argv[2], 'r');",
      "const head = Buffer.alloc(200);",
      "const read = fs.readSync(handle, head);",
      "console.log(`PROBE first=[${head.subarray(0, read).toString('latin1').split('\\n')[0]}] bytes=${fs.fstatSync(handle).size}`);",
      "",
    ].join("\n"),
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/_API_KEY$|^TELEGRAM|^DISCORD|^SLACK|^OPENCLAW_|^VITEST|^NODE_OPTIONS$/iu.test(key)),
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
  await until("the Telegram channel to start polling", () => polls > 0, 150_000);
}
function killTree(force) {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(gateway.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-gateway.pid, force ? "SIGKILL" : "SIGTERM");
  } catch {}
}
let cleaning;
function cleanup() {
  return (cleaning ??= (async () => {
    for (const db of databases.values()) {
      try {
        db.close();
      } catch {}
    }
    if (gateway?.pid) {
      if (gatewayExit === undefined) killTree(false);
      for (let waited = 0; gatewayExit === undefined && waited < 10_000; waited += 100) await sleep(100);
      killTree(true);
    }
    for (const wake of waiters.splice(0)) wake();
    for (const server of [telegram, model]) {
      server.closeAllConnections();
      server.close();
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  })());
}

// ---- scenarios -------------------------------------------------------------------
function snapshot(file, storeBefore, stagedBefore) {
  const store = storeFiles().filter((item) => !storeBefore.has(item));
  const staged = stagedFiles().filter((item) => !stagedBefore.has(item));
  return {
    getFile: file.getFile,
    downloads: file.downloads,
    storeFiles: store.length,
    storeBytes: store.reduce((sum, item) => sum + sizeOf(item), 0),
    copies: staged.length,
    copyBytes: staged.reduce((sum, item) => sum + sizeOf(item), 0),
    copyAliases: staged.map((item) => aliasOf(relative(item))).sort(),
    stagedPaths: staged,
  };
}
// Delivers one message, failing it `failures` times before the model may answer.
async function runMessage(marker, file, request, { failures = 0, afterFailure } = {}) {
  const storeBefore = new Set(storeFiles());
  const stagedBefore = new Set(stagedFiles());
  const sentBefore = sent.length;
  const deliveries = [];
  const add = (outcome) => {
    const { stagedPaths, ...state } = snapshot(file, storeBefore, stagedBefore);
    const saw = modelSaw[marker];
    const delivery = { delivery: deliveries.length + 1, outcome, ...state, pathGivenToModel: saw?.staged ? aliasOf(saw.staged) : "model not reached" };
    deliveries.push(delivery);
    say(
      `${marker} delivery ${delivery.delivery} ${outcome}: downloads=${delivery.downloads} store=${delivery.storeFiles} files/${delivery.storeBytes} B` +
        ` staged=${delivery.copies} copies/${delivery.copyBytes} B [${delivery.copyAliases.join(",")}] model=${delivery.pathGivenToModel}`,
    );
    return stagedPaths;
  };
  if (failures) setFault(true);
  let faultsBefore = faultsLogged;
  const updateId = sendToBot(marker, file, request);
  for (let attempt = 1; attempt <= failures; attempt += 1) {
    const row = await until(`failed delivery ${attempt} of ${marker}`, () => {
      const current = ingressRow(updateId);
      if (current?.status === "completed" || current?.status === "failed") {
        throw new Error(`${marker}: the update became ${current.status} instead of being kept for retry`);
      }
      return current?.status === "pending" && current.attempts >= attempt ? current : undefined;
    }, 90_000);
    const staged = add("failed");
    deliveries.at(-1).attempts = row.attempts;
    deliveries.at(-1).ingressLastError = redact(row.lastError);
    // Releases differ in what they keep in last_error, so the gateway log counts too.
    deliveries.at(-1).injectedFailureSeen = String(row.lastError).includes(FAULT) || faultsLogged > faultsBefore;
    faultsBefore = faultsLogged;
    afterFailure?.(attempt, staged);
  }
  if (failures) setFault(false);
  const expected = marker === "C2" ? "EDITED C2" : marker === "C1" ? "SAVED C1" : `PROOF ${marker}:`;
  const reply = await until(`the reply for ${marker}`, () => sent.slice(sentBefore).find((item) => item.text.includes(expected) || /TOOL-FAILED|NO-STAGED-PATH/u.test(item.text)), 90_000);
  await until(`ingress completion of ${marker}`, () => ingressRow(updateId)?.status === "completed");
  const staged = add("succeeded");
  const result = {
    deliveries,
    reply: redact(reply.text),
    failureNoticesToChat: sent.slice(sentBefore).length - 1,
    staged,
    modelPath: modelSaw[marker]?.staged ? path.join(workspace, modelSaw[marker].staged) : undefined,
  };
  scenarios[marker] = { attachment: { name: file.name, bytes: file.size }, deliveries, reply: result.reply, otherMessagesToChat: result.failureNoticesToChat };
  return result;
}
const series = (deliveries) => deliveries.map((item) => item.copies).join(",");

async function scenarioBig(marker, fileId, failures, damage) {
  const file = defineFile(fileId, `report-${marker.toLowerCase()}.dat`, "application/octet-stream", marker);
  let damaged;
  const result = await runMessage(marker, file, "Read the attached document.", {
    failures,
    ...(damage
      ? {
          afterFailure: (attempt, staged) => {
            if (attempt === 2 && damage === "edited") {
              fs.rmSync(damaged);
              say(`${marker} deleted the edited ${aliasOf(relative(damaged))}`);
            }
            if (attempt > 1) return;
            if (staged.length !== 1) throw new Error(`expected one staged copy before removing the marker, found ${staged.length}`);
            damaged = staged[0];
            if (damage === "marker") {
              fs.rmSync(path.join(path.dirname(damaged), ".gitignore"));
              say(`${marker} removed the .gitignore marker of ${aliasOf(relative(damaged))}`);
            } else if (damage === "edited") {
              const handle = fs.openSync(damaged, "r+");
              fs.writeSync(handle, "edited by hand", 0);
              fs.closeSync(handle);
              say(`${marker} edited ${aliasOf(relative(damaged))}`);
            } else if (damage === "readonly") {
              fs.chmodSync(damaged, 0o400);
              fs.chmodSync(path.dirname(damaged), 0o500);
              say(`${marker} kept ${aliasOf(relative(damaged))} intact but made it and its directory read-only`);
            } else {
              fs.rmSync(damaged);
              fs.chmodSync(path.dirname(damaged), 0o500);
              say(`${marker} deleted ${aliasOf(relative(damaged))} and made its directory read-only`);
            }
          },
        }
      : {}),
  });
  const { deliveries } = result;
  check(marker, `the update was delivered ${failures + 1} times`, deliveries.length === failures + 1 && deliveries.slice(0, -1).every((item) => item.injectedFailureSeen), `${deliveries.length} deliveries, ${failures} failed by the injected storage error`);
  check(marker, "each delivery downloaded the file again", file.downloads === deliveries.length, `${file.downloads} downloads`);
  const expected = `PROOF ${marker}: first line "PROOF-${marker} first line of the synthetic document", ${file.size} bytes`;
  check(marker, "the model read the staged file with a real tool call", result.reply.includes(`PROOF-${marker} first line`) && result.reply.includes(String(file.size)), result.reply.includes("PROOF") ? expected : result.reply);
  const intact = result.modelPath !== undefined && fs.existsSync(result.modelPath) && sha256(result.modelPath) === file.sha256;
  check(marker, "the path given to the model has the uploaded bytes", intact, intact ? "sha256 matches" : "missing or different");
  if (damage === "locked") {
    const after = deliveries.slice(1).map((item) => item.copies);
    check(marker, "one replacement is kept outside the locked directory", after.every((copies) => copies === 1), `copies per delivery: ${series(deliveries)}`, { copyCount: true });
    fs.chmodSync(path.dirname(damaged), 0o700);
  } else if (damage === "readonly") {
    const after = deliveries.slice(1).map((item) => item.copies);
    check(marker, "the read-only copy gets one replacement", after.every((copies) => copies === 2), `copies per delivery: ${series(deliveries)}`, { copyCount: true });
    let editable = false;
    try {
      fs.accessSync(result.modelPath, fs.constants.W_OK);
      fs.accessSync(path.dirname(result.modelPath), fs.constants.W_OK);
      editable = true;
    } catch {}
    check(marker, "the model got a copy it can edit", editable && result.modelPath !== damaged, editable ? "file and directory are writable" : "read-only copy");
    fs.chmodSync(path.dirname(damaged), 0o700);
  } else if (damage === "edited") {
    check(marker, "the replacement is found again after the edited copy is deleted", series(deliveries) === "1,2,1,1", `copies per delivery: ${series(deliveries)}`, { copyCount: true });
    const aliases = deliveries.map((item) => item.copyAliases);
    check(marker, "its path does not change", aliases[2].length === 1 && aliases[1].includes(aliases[2][0]) && aliases[3][0] === aliases[2][0], aliases.map((item) => item.join("+")).join(" -> "), { copyCount: true });
  } else if (damage) {
    const after = deliveries.slice(1).map((item) => item.copies);
    check(marker, "copies stop growing after the marker is removed", after.every((copies) => copies === after[0]) && after[0] === 2, `copies per delivery: ${series(deliveries)}`, { copyCount: true });
    check(marker, "the damaged directory is left as it was", fs.existsSync(damaged) && sha256(damaged) === file.sha256, "earlier copy still present and unchanged");
  } else {
    check(marker, "redeliveries reuse one staged copy", deliveries.every((item) => item.copies === 1), `copies per delivery: ${series(deliveries)}`, { copyCount: true });
  }
}

async function scenarioSmall() {
  const first = await runMessage("C1", defineFile("notes1", "notes.txt", "text/plain"), "Keep these notes.");
  const firstPath = first.modelPath;
  const before = firstPath && fs.existsSync(firstPath) ? sha256(firstPath) : undefined;
  const second = await runMessage("C2", defineFile("notes2", "notes.txt", "text/plain"), "Edit these notes.");
  const paths = firstPath && second.modelPath ? `${aliasOf(relative(firstPath))} and ${aliasOf(relative(second.modelPath))}` : "a path is missing";
  check("C", "two messages with identical content get different paths", Boolean(firstPath && second.modelPath && firstPath !== second.modelPath), paths);
  const edited = second.modelPath && fs.readFileSync(second.modelPath, "utf8").startsWith("Edited by the second turn.");
  check("C", "the second turn edited its own copy with a real tool call", Boolean(edited), edited ? "write tool changed the file" : "file not changed");
  const unchanged = before !== undefined && fs.existsSync(firstPath) && sha256(firstPath) === before && before === createHash("sha256").update(NOTES).digest("hex");
  check("C", "the first message's copy is unchanged on disk", unchanged, unchanged ? "sha256 matches the upload" : "changed or missing");
}

// Control, informational only: what a plain model error does.
async function scenarioModelError() {
  const sentBefore = sent.length;
  const updateId = sendToBot("D", undefined, "Say hello.");
  await until("the model request of D", () => modelSaw.D?.requests, 60_000);
  await until("a chat message for D", () => sent.length > sentBefore, 60_000);
  await sleep(4_000);
  const row = ingressRow(updateId);
  scenarios.D = { ingressStatus: row?.status, ingressAttempts: row?.attempts, modelRequests: modelSaw.D.requests, chatMessages: sent.slice(sentBefore).map((item) => redact(item.text)) };
  say(`INFO D: model HTTP 400 -> ingress status=${row?.status} failed attempts=${row?.attempts} (no redelivery when status is completed)`);
}

function table() {
  const rows = [["scenario", "deliveries", "downloads", "store files", "staged copies per delivery", "staged bytes at end", "result"]];
  for (const marker of ["A", "B", "E", "F", "G", "C1", "C2"]) {
    const scenario = scenarios[marker];
    const own = checks.filter((item) => item.scenario === (marker.startsWith("C") ? "C" : marker));
    const result = own.some((item) => item.status === "FAIL") ? "FAIL" : own.some((item) => item.status === "INFO") ? "reported (baseline)" : own.length ? "PASS" : "NOT RUN";
    const last = scenario?.deliveries.at(-1);
    rows.push([marker, scenario?.deliveries.length ?? "-", last?.downloads ?? "-", last?.storeFiles ?? "-", scenario ? series(scenario.deliveries) : "-", last?.copyBytes ?? "-", result].map(String));
  }
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join(" | "));
}

let failure;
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
  const telegramPort = await listen(telegram);
  const modelPort = await listen(model);
  await startGateway(telegramPort, modelPort);
  say("gateway is polling the fake Bot API");
  const warmupBefore = sent.length;
  sendToBot("W", undefined, "Hello.");
  await until("the warm-up reply", () => sent.slice(warmupBefore).some((item) => item.text.includes("Ready.")), 120_000);
  await scenarioSmall();
  // Background startup work checks the database schema once. Injecting the failure earlier would trip that check instead.
  await until("the end of startup maintenance", () => /post-ready\.startup-maintenance [\d.]+ms/u.test(gatewayLog), 120_000);
  await sleep(3_000);
  await scenarioBig("A", "bigA", 4);
  await scenarioBig("B", "bigB", 3, "marker");
  await scenarioBig("G", "bigG", 3, "edited");
  if (process.platform !== "win32") {
    await scenarioBig("E", "bigE", 3, "locked");
    await scenarioBig("F", "bigF", 3, "readonly");
  }
  await scenarioModelError();
} catch (error) {
  failure = redact(error?.stack ?? error);
  say(`FAIL run: ${redact(error?.message ?? error)}`);
} finally {
  clearTimeout(hardStop);
  await cleanup().catch((error) => {
    failure ??= redact(error);
    say(`FAIL cleanup: ${redact(error.message)}`);
  });
}
const summary = table();
for (const row of summary) lines.push(row), console.log(row);
const failed = failure !== undefined || checks.some((item) => item.status === "FAIL");
const verdict = `overall: ${failed ? "FAIL" : "PASS"}${baseline ? " (baseline: copy counts reported, not enforced)" : ""}`;
lines.push(verdict);
console.log(verdict);
fs.writeFileSync(path.join(outDir, "output.txt"), `${lines.join("\n")}\n`);
fs.writeFileSync(
  path.join(outDir, "trace.json"),
  `${JSON.stringify(
    {
      label,
      baseline,
      openclawVersion: version,
      node: process.versions.node,
      platform: process.platform,
      failureInjection: "SQLite trigger in the temporary agent database rejects INSERT INTO session_pending_inputs",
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
