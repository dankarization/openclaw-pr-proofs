// Leaves two voice recordings in the delivery queue of an installed openclaw@2026.12.24, then starts this build on the same state.
// The installed copy has one added line: with PROOF_STOP_AFTER_QUEUE it waits after queueing, so the kill always lands between queueing and sending.
// Usage: node --import ./scripts/tsx.mjs .artifacts/proof-178824/upgrade.mts <outDir> <old openclaw package dir>
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.ts";

const out = path.resolve(process.argv[2]!);
const old = path.resolve(process.argv[3]!);
fs.mkdirSync(out, { recursive: true });
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const oldVersion = JSON.parse(fs.readFileSync(path.join(old, "package.json"), "utf8")).version;
// Comparison run: PROOF_STAY_ON_OLD=1 starts the old version again instead of this build.
const stayOnOld = Boolean(process.env.PROOF_STAY_ON_OLD);
// PROOF_ORDER=silent-first queues the recording without a caption first.
const silentFirst = process.env.PROOF_ORDER === "silent-first";
const started = Date.now();
const trace: Record<string, unknown>[] = [];
const log = (event: string, fields: Record<string, unknown> = {}) => {
  trace.push({ t: Date.now() - started, event, ...fields });
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${event} ${JSON.stringify(fields)}`);
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const requests: { method: string; parts: unknown }[] = [];
const peer = http.createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  requests.push({ method: rpc.method, parts: rpc.params?.message?.parts });
  log("peer receives a request", { method: rpc.method, parts: rpc.params?.message?.parts });
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { task: { id: randomUUID(), contextId: rpc.params.message.contextId, status: { state: "TASK_STATE_WORKING" } } } }));
});
await new Promise<void>((resolve) => peer.listen(0, "127.0.0.1", resolve));
const peerPort = (peer.address() as { port: number }).port;
const entrypoint = [path.join(old, "openclaw.mjs")];
const instance = await createOpenClawTestInstance({
  name: "upgrade-178824",
  entrypoint,
  startTimeoutMs: 600_000,
  env: { PROOF_STOP_AFTER_QUEUE: "1", OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, OPENCLAW_SKIP_CHANNELS: undefined, OPENCLAW_SKIP_PROVIDERS: undefined, VITEST: undefined },
  config: {
    update: { checkOnStart: false },
    cron: { enabled: false },
    logging: { audit: { messages: "all" } },
    models: { catalogRefresh: { enabled: false } },
    agents: { ownership: "explicit", defaults: { workspace: "${OPENCLAW_WORKSPACE_DIR}" }, entries: { main: {} } },
    plugins: { allow: ["a2a"], entries: { a2a: { enabled: true } } },
    channels: { a2a: { enabled: true, peers: { modern: { token: "synthetic-inbound-1", url: `http://127.0.0.1:${peerPort}/` } } } },
  },
});
const workspace = instance.state.path("public-workspace");
instance.env.OPENCLAW_WORKSPACE_DIR = workspace;
fs.mkdirSync(workspace, { recursive: true });
const wav = Buffer.alloc(44 + 1600);
wav.write("RIFF", 0); wav.writeUInt32LE(36 + 1600, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(1600, 40);
fs.writeFileSync(path.join(workspace, "voice.wav"), wav);

const openState = () => new DatabaseSync(path.join(instance.stateDir, "state", "openclaw.sqlite"), { readOnly: true });
const queue = () => {
  const db = openState();
  try {
    return (db.prepare("SELECT * FROM delivery_queue_entries WHERE channel = 'a2a' ORDER BY enqueued_at").all() as Record<string, any>[]).map((row) => {
      const entry = JSON.parse(row.entry_json);
      const batch = entry.preparedBatch;
      return {
        status: row.status,
        retries: row.retry_count,
        sendStarted: row.platform_send_started_at !== null,
        ...(row.recovery_state ? { recovery: row.recovery_state } : {}),
        ...(row.last_error ? { error: String(row.last_error).replaceAll(/[A-Z]:[\\/][^\s"']+/gu, "<path>") } : {}),
        channelNormalized: batch?.channelNormalized,
        payloads: batch?.entries?.map(({ payload }: any) => payload && { text: payload.text, audioAsVoice: payload.audioAsVoice, media: [payload.mediaUrl, ...(payload.mediaUrls ?? [])].filter(Boolean).length > 0 }),
      };
    });
  } finally { db.close(); }
};
const audit = () => {
  const db = openState();
  try {
    return db.prepare("SELECT action, status, message_outcome AS outcome, reason_code AS reason, delivery_kind AS kind, failure_stage AS stage, result_count AS results FROM audit_events WHERE channel = 'a2a' ORDER BY sequence").all();
  } finally { db.close(); }
};
const results: Record<string, unknown> = {};
let failed = false;
try {
  await instance.startGateway();
  log("old gateway ready", { version: oldVersion });
  const messages = [["captioned", "Weekly orders, read aloud."], ["silent", ""]];
  if (silentFirst) messages.reverse();
  const sends: Promise<void>[] = [];
  for (const [index, [name, message]] of messages.entries()) {
    sends.push(instance.cli(["gateway", "call", "send", "--json", "--timeout", "600000", "--params", JSON.stringify({ channel: "a2a", to: "modern", agentId: "main", ...(message ? { message } : {}), mediaUrl: path.join(workspace, "voice.wav"), asVoice: true, idempotencyKey: randomUUID() })], { timeoutMs: 600_000 })
      .then((result) => { results[name!] = (result.stderr || result.stdout).slice(-600); }, () => {}));
    for (let waited = 0; queue().length <= index; waited += 250) {
      if (waited > 90_000 || results[name!]) throw new Error(`the recordings were not queued\n${results[name!]}`);
      await pause(250);
    }
  }
  log("old delivery queue", { version: oldVersion, entries: queue(), peerRequests: requests.length });
  await instance.crashGateway();
  await Promise.allSettled(sends);
  log("old gateway killed before either send", { entries: queue().length, peerRequests: requests.length });
  if (process.env.PROOF_OLD_ONLY) throw new Error("stop here");
  if (!stayOnOld) entrypoint[0] = path.resolve("dist/index.js");
  delete instance.env.PROOF_STOP_AFTER_QUEUE;
  await instance.startGateway();
  log(stayOnOld ? "old gateway started again on the same state" : "this build is ready on the same state", stayOnOld ? { version: oldVersion } : { commit });
  // The recording without a caption stays in the queue on both versions, so only the caption is awaited.
  for (let waited = 0; requests.length === 0; waited += 1000) {
    if (waited > 240_000) break;
    await pause(1000);
  }
  await pause(45_000);
  log("queue after recovery", { entries: queue(), peerRequests: requests });
  log("message audit", { events: audit() });
  const call = async (method: string, params: object) => {
    const result = await instance.cli(["gateway", "call", method, "--json", "--params", JSON.stringify(params)], { timeoutMs: 180_000 });
    if (result.code !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  };
  const records: unknown[] = [];
  for (const { key } of (await call("sessions.list", {})).sessions as { key: string }[]) {
    const { messages } = (await call("chat.history", { sessionKey: key })) as { messages: { role: string; content: unknown }[] };
    records.push({ session: key, messages: messages.map(({ role, content }) => ({ role, content })) });
  }
  log("conversation records", { records });
  const lines = instance.logs().split("\n").filter((line) => line.includes("[delivery-recovery]")).map((line) => line.replaceAll(/\u001b\[\d+m/gu, "").replaceAll(/[A-Z]:[\\/][^\s"']+/gu, "<path>").replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, "<id>"));
  fs.writeFileSync(path.join(out, "gateway-recovery.log"), `${lines.join("\n")}\n`);
  if (stayOnOld) { log("comparison finished"); } else {
  if (requests.length !== 1) throw new Error(`expected one peer request, got ${requests.length}`);
  const text = (requests[0]!.parts as { text?: string }[]).map((part) => part.text).join("");
  if (/voice\.wav|audio/u.test(JSON.stringify(records))) throw new Error("the conversation names a recording");
  if (text !== "Weekly orders, read aloud.") throw new Error(`unexpected text: ${text}`);
  }
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await instance.cleanup().catch((error) => { failed = true; console.error("cleanup", error); });
  peer.closeAllConnections();
  peer.close();
  fs.writeFileSync(path.join(out, "upgrade-trace.json"), JSON.stringify({ from: oldVersion, ...(stayOnOld ? { to: oldVersion } : { commit }), trace }, null, 2));
}
process.exitCode = failed ? 1 : 0;
