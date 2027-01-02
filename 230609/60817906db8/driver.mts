// Runs one isolated Gateway + built Control UI + scripted loopback model and records what a person sees.
// Usage: node --import ./scripts/tsx.mjs .artifacts/proof-230609/driver.mts <label> <outDir> [scenario,...]
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium, type Page, type WebSocketRoute } from "playwright";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.ts";
import { writeOpenAiResponsesSse, writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.ts";
import { waitForControlUiGatewayReady } from "../../ui/src/test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../../ui/src/test-helpers/control-ui-e2e-session-urls.ts";
import { ControlUiWebSocketFrames } from "../../ui/src/test-helpers/control-ui-websocket-frames.ts";

const [label = "repair", outRoot = "F:/oc-proofs/230609", only] = process.argv.slice(2);
const wanted = only ? new Set(only.split(",")) : undefined;
const out = path.join(outRoot, label);
fs.mkdirSync(out, { recursive: true });
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
type Event = { t: number; scenario: string; event: string; [key: string]: unknown };
const trace: Event[] = [];
const results: Record<string, unknown>[] = [];
let scenario = "setup";
const aliases = new Map<string, string>();
const alias = (kind: string, value: unknown) => {
  if (typeof value !== "string" || !value) return undefined;
  const key = `${kind}:${value}`;
  if (!aliases.has(key)) aliases.set(key, `${kind}-${[...aliases.keys()].filter((k) => k.startsWith(`${kind}:`)).length + 1}`);
  return aliases.get(key);
};
const log = (event: string, fields: Record<string, unknown> = {}) => {
  trace.push({ t: Date.now() - started, scenario, event, ...fields });
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${scenario}: ${event} ${JSON.stringify(fields)}`);
};
const until = async (what: string, check: () => unknown, timeout = 240_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
};

const holds = path.join(out, `.holds-${process.pid}`);
fs.mkdirSync(holds, { recursive: true });
const holdScript = path.join(holds, "report.cjs");
fs.writeFileSync(
  holdScript,
  `const fs=require("fs"),p=require("path");const id=process.argv[2];const f=(x)=>p.join(__dirname,id+x);
fs.writeFileSync(f(".started"),"");console.log("Report "+id+" is running.");
const timer=setInterval(()=>{if(fs.existsSync(f(".release"))){clearInterval(timer);console.log("Report "+id+" finished with 42 rows.");fs.writeFileSync(f(".finished"),"");}},100);`,
);
const hold = (id: string) => ({
  started: () => fs.existsSync(path.join(holds, `${id}.started`)),
  finished: () => fs.existsSync(path.join(holds, `${id}.finished`)),
  release: () => { fs.writeFileSync(path.join(holds, `${id}.release`), ""); log("command released", { id }); },
});

type Item = { type?: string; role?: string; content?: unknown; output?: unknown; call_id?: string };
const textOf = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value ?? "");
const modelRequests: { id: string; corrections: string[]; outputs: string[] }[] = [];
const model = http.createServer(async (request, response) => {
  if (request.method !== "POST" || !request.url?.startsWith("/v1/responses")) {
    request.resume();
    response.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const input: (Item & { arguments?: string })[] = JSON.parse(Buffer.concat(chunks).toString("utf8")).input ?? [];
  const joined = input.map((item) => textOf(item.content ?? item.output)).join("\n");
  const id = [...joined.matchAll(/\[report ([a-z0-9-]+)\]/gu)].at(-1)?.[1] ?? "none";
  const corrections = input.filter((item) => item.role === "user").flatMap((item) => textOf(item.content).match(/\(note [A-Z]\)/gu) ?? []);
  const outputs = input.filter((item) => item.type === "function_call_output").map((item) => {
    const output = textOf(item.output);
    return output.includes("finished with 42 rows") ? "command finished" : /Interrupted by a new message/u.test(output) ? "wait interrupted, command still running" : "other";
  });
  modelRequests.push({ id, corrections, outputs });
  log("model request", { report: id, corrections, commandResults: outputs });
  if (!input.some((item) => item.type === "function_call" && String(item.arguments).includes(`report.cjs ${id}`)) && id !== "none") {
    const item = { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: "exec", arguments: JSON.stringify({ command: `node report.cjs ${id}`, title: "Build the monthly report", yieldMs: 110_000, timeoutSeconds: 300, host: "gateway" }) };
    writeOpenAiResponsesSse(response, [
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: `r_${id}_${modelRequests.length}`, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]);
    return;
  }
  if (!corrections.length && joined.includes(`[report ${id}] [then the model fails]`)) {
    const failure = path.join(holds, `${id}-failure`);
    fs.writeFileSync(`${failure}.started`, "");
    while (!fs.existsSync(`${failure}.release`)) await sleep(100);
    log("the model fails, which ends the reply", { report: id });
    response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { type: "invalid_request_error", message: "The report model stopped." } }));
    return;
  }
  const pauses = joined.match(/\[think (\d+)s\]/u);
  if (pauses && corrections.length) await sleep(Number(pauses[1]) * 1_000);
  writeOpenAiResponsesText(response, {
    text: corrections.length ? `Understood. I read ${[...new Set(corrections)].join(" and ")}.` : "The report is ready.",
    messageId: `m_${modelRequests.length}`,
    responseId: `r_${modelRequests.length}`,
  });
});
await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
const modelPort = (model.address() as { port: number }).port;

const instance = await createOpenClawTestInstance({
  name: "proof-230609",
  entrypoint: ["dist/index.js"],
  startTimeoutMs: 1_800_000,
  env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
  config: {
    update: { checkOnStart: false },
    gateway: { controlUi: { enabled: true } },
    cron: { enabled: false },
    tools: { profile: "full", codeMode: false, toolSearch: false, exec: { host: "gateway", mode: "full", notifyOnExit: false } },
    agents: {
      ownership: "explicit",
      defaults: { workspace: "${OPENCLAW_WORKSPACE_DIR}", model: "fixture/scripted", modelPolicy: { allow: ["fixture/*"] } },
      // The second agent has no process tool, so its commands can't move to the background.
      entries: { main: { identity: { name: "Report helper" } }, plain: { identity: { name: "Plain helper" }, tools: { deny: ["process"] } } },
    },
    models: {
      catalogRefresh: { enabled: false },
      providers: { fixture: { api: "openai-responses", apiKey: "synthetic-fixture-key", baseUrl: `http://127.0.0.1:${modelPort}/v1`, models: [{ id: "scripted", name: "Scripted model" }] } },
    },
    plugins: { allow: [] },
  },
});
instance.env.OPENCLAW_WORKSPACE_DIR = instance.state.path("public-workspace");
fs.mkdirSync(instance.env.OPENCLAW_WORKSPACE_DIR, { recursive: true });
// The command starts it from the workspace, so no local path is on screen.
for (const agent of ["main", "plain"]) {
  const workspace = path.join(instance.env.OPENCLAW_WORKSPACE_DIR, agent);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "report.cjs"), `require(${JSON.stringify(holdScript)});`);
}
const cli = async (args: string[]) => {
  const result = await instance.cli(args, { timeoutMs: 600_000 });
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout;
};

// One rule may intercept the next chat.steerNow. Everything else passes through unchanged.
type Rule = { kind: "cut-before-response" | "cut-before-request" | "foreign-session" | "late" } | { kind: "substitute"; payload: unknown };
let rule: Rule | undefined;
let deliverLate: (() => void) | undefined;
let failHistory = false;
let backgroundWait = false;
let live: { send: (raw: string) => void } | undefined;
const shown = new Map<string, string>();
const observed: { method: string; params: Record<string, unknown> }[] = [];
const tracked = new Set(["chat.send", "chat.steerNow", "chat.history", "chat.startup", "sessions.patch"]);
async function installProxy(page: Page) {
  await page.routeWebSocket(/.*/u, (socket: WebSocketRoute) => {
    const server = socket.connectToServer();
    live = { send: (raw: string) => server.send(raw) };
    log("page opens a Gateway connection");
    const frames = new ControlUiWebSocketFrames();
    const pending = new Map<string, { method: string; drop: boolean }>();
    const cut = (why: string) => {
      log("connection cut by the proxy", { why });
      void server.close({ code: 1001, reason: "proof" });
      void socket.close({ code: 1001, reason: "proof" });
    };
    socket.onMessage((raw) => {
      frames.sent(raw);
      const frame = JSON.parse(String(raw));
      // Right after a reconnect the history comes with the message subscription, afterwards with chat.history.
      if (frame.type === "req" && frame.method === "sessions.messages.subscribe" && frame.params?.initialHistory) {
        log("rpc request", { method: frame.method, initialHistory: true, request: alias("req", frame.id) });
        if (failHistory) {
          log("history read fails (written by the proxy)", { method: frame.method, request: alias("req", frame.id) });
          socket.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { code: "UNAVAILABLE", message: "History is unavailable" } }));
          return;
        }
      }
      if (frame.type === "req" && (tracked.has(frame.method) || Array.isArray(frame.params?.inputRunIds))) {
        const params = frame.params ?? {};
        const steer = frame.method === "chat.steerNow";
        const active = steer ? rule : undefined;
        if (steer) rule = undefined;
        observed.push({ method: frame.method, params });
        const inputs = Array.isArray(params.inputRunIds) ? params.inputRunIds.map((id: string) => alias("run", id)) : undefined;
        if (frame.method !== "chat.history" || inputs) {
          log("rpc request", { method: frame.method, request: alias("req", frame.id), run: alias("run", params.runId ?? params.idempotencyKey), ...(params.queueMode ? { queueMode: params.queueMode } : {}), ...(params.retryQueued ? { retryQueued: true } : {}), ...(inputs ? { inputRunIds: inputs } : {}), ...(active ? { proxy: active.kind } : {}) });
          pending.set(frame.id, { method: frame.method, drop: active?.kind === "cut-before-response" });
        }
        if (failHistory && (frame.method === "chat.history" || frame.method === "chat.startup")) {
          log("history read fails (written by the proxy)", { method: frame.method, request: alias("req", frame.id) });
          socket.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { code: "UNAVAILABLE", message: "History is unavailable" } }));
          return;
        }
        if (active?.kind === "cut-before-request") { cut("the request never reached the Gateway"); return; }
        if (active?.kind === "substitute") {
          log("rpc response (written by the proxy)", { request: alias("req", frame.id), payload: active.payload });
          socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: active.payload }));
          return;
        }
        if (active?.kind === "late") {
          log("the proxy holds the request back");
          deliverLate = () => { log("the held request reaches the Gateway"); server.send(raw); };
          return;
        }
        if (active?.kind === "foreign-session") {
          server.send(JSON.stringify({ ...frame, params: { ...params, sessionKey: "agent:main:not-this-chat" } }));
          return;
        }
      }
      server.send(raw);
    });
    server.onMessage((raw) => {
      const seen = frames.received(raw);
      const text = seen?.complete ? seen.text : undefined;
      const frame = text ? JSON.parse(text) : undefined; if (process.env.PROOF_DUMP && text && text.includes(process.env.PROOF_DUMP_ID ?? 'send-now-lost')) fs.appendFileSync(process.env.PROOF_DUMP, `${Date.now()} ${text}\n`);
      if (frame?.type === "res" && String(frame.id).startsWith("proof-")) { if (!frame.ok || frame.payload?.runId) log("Gateway answered the queued message", { ok: frame.ok, error: frame.error }); return; }
      const items = (frame?.payload?.pendingInputs ?? frame?.payload)?.items;
      if (Array.isArray(items)) for (const item of items) {
        if (!item?.runId) continue;
        const state = JSON.stringify({ state: item.state, queued: item.queued, steerNow: item.steerNow, steerOutcome: item.steerOutcome });
        if (shown.get(item.runId) === state) continue;
        shown.set(item.runId, state);
        log("Gateway reports the waiting message", { run: alias("run", item.runId), ...JSON.parse(state) });
      }
      const request = frame?.type === "res" ? pending.get(frame.id) : undefined;
      if (request) {
        pending.delete(frame.id);
        const { payload } = frame;
        log(request.drop ? "rpc response withheld by the proxy" : "rpc response", {
          method: request.method, request: alias("req", frame.id), ok: frame.ok,
          ...(frame.ok ? {} : { error: frame.error }),
          ...(request.method === "chat.steerNow" ? { payload } : {}),
          ...(request.method === "chat.history" && payload?.inputReceipts ? { inputReceipts: payload.inputReceipts.map((r: { runId: string; state: string; queued?: boolean; cancelled?: boolean }) => ({ run: alias("run", r.runId), state: r.state, queued: r.queued, cancelled: r.cancelled })) } : {}),
        });
        if (request.drop) { cut("the Gateway answered but the page never got it"); return; }
      }
      const page = frame?.payload?.pendingInputs ?? frame?.payload;
      if (backgroundWait && Array.isArray(page?.items) && page.items.length && String(raw) === text) {
        page.waitingFor = "background";
        log("the proxy marks the queue as waiting for background work");
        socket.send(JSON.stringify(frame));
        return;
      }
      socket.send(raw);
    });
  });
}

const videos: Record<string, string> = {};
const steerCalls = () => observed.filter(({ method }) => method === "chat.steerNow").length;
const browser = await chromium.launch(process.env.PROOF_CHROME ? { executablePath: process.env.PROOF_CHROME } : {});
let failed = false;
try {
  await instance.startGateway();
  log("gateway ready", { commit });
  const context = await browser.newContext({ viewport: { width: 1180, height: 760 }, colorScheme: "light", recordVideo: { dir: path.join(out, "video"), size: { width: 1180, height: 760 } } });
  await context.addInitScript(() => {
    localStorage.setItem("openclaw:control-ui:community-invite:v3", JSON.stringify({ dismissedAtMs: 1770000000000 }));
  });
  context.setDefaultTimeout(240_000);
  const pairing = await context.newPage();
  let raw = "";
  await sleep(20_000);
  for (let attempt = 1; !raw; attempt++) raw = await cli(["dashboard", "--json"]).catch((error) => { log("pairing link not ready", { attempt, error: String(error).slice(0, 300) }); if (attempt === 6) throw error; return ""; });
  const handoff = JSON.parse(raw);
  if (!handoff.browserUrl) throw new Error("no pairing link");
  await pairing.goto(handoff.browserUrl);
  await waitForControlUiGatewayReady(pairing, 300_000);
  const script = await pairing.locator('script[type="module"][src]').first().getAttribute("src");
  log("control ui", { bundle: script });
  await pairing.close();
  const baseUrl = `http://127.0.0.1:${instance.port}/`;

  const open = async (id: string, mode: "steer" | "queue", options: { agentId?: string; before?: string; history?: number } = {}) => {
    const { agentId = "main" } = options;
    const key = `agent:${agentId}:${id}`;
    await cli(["gateway", "call", "sessions.create", "--json", "--timeout", "300000", "--params", JSON.stringify({ key, agentId, label: `Monthly report (${id})` })]);
    const page = await context.newPage();
    videos[scenario] = await page.video()!.path();
    page.on("pageerror", (error) => log("page error", { message: String(error) }));
    await installProxy(page);
    // Added after the proxy, so it sees the sockets that the page really uses.
    await page.addInitScript(`window.proofSockets = []; window.WebSocket = new Proxy(window.WebSocket, { construct(target, args) { const socket = Reflect.construct(target, args); window.proofSockets.push(socket); return socket; } });`);
    await page.addInitScript((saved) => {
      for (const name of Object.keys(localStorage)) {
        if (!name.startsWith("openclaw.control.settings.v1")) continue;
        localStorage.setItem(name, JSON.stringify({ ...JSON.parse(localStorage.getItem(name) ?? "{}"), chatFollowUpMode: saved }));
      }
    }, mode);
    await page.goto(controlUiSessionUrl(baseUrl, key));
    await waitForControlUiGatewayReady(page, 240_000);
    const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
    const composer = pane.getByRole("textbox", { name: "Chat composer", exact: true });
    await composer.waitFor();
    const send = async (text: string) => { await composer.fill(text); await composer.press("Enter"); log("user sends", { text }); };
    const shot = async (name: string, reasons: "open" | "closed" = "open") => { if (reasons === "open") await openReasons(pane); await page.screenshot({ path: path.join(out, `${name}.png`) }); log("screenshot", { file: `${name}.png` }); };
    if (options.history) {
      for (let n = 1; n <= options.history; n++) live!.send(JSON.stringify({ type: "req", id: `proof-${randomUUID()}`, method: "chat.inject", params: { sessionKey: key, message: `Archived report ${n}. ${"Every row was checked against the source. ".repeat(1 + (n % 4))}` } }));
      await pane.getByText(`Archived report ${options.history}.`).first().waitFor();
      log("the chat has a long history", { messages: options.history });
    }
    if (options.before) { await send(options.before); await sleep(4_000); }
    await send(`Build the monthly report. [report ${id}]`);
    await until("command start", hold(id).started);
    const queueHere = async (text: string) => {
      log("the same person queues a message on the Gateway", { text });
      live!.send(JSON.stringify({ type: "req", id: `proof-${randomUUID()}`, method: "chat.send", params: { sessionKey: key, message: text, queueMode: "followup", idempotencyKey: randomUUID() } }));
      await pane.locator(".chat-queue__item", { hasText: text }).waitFor();
      await sleep(1_500);
    };
    const sendQueued = async (text: string) => {
      log("a second client queues a message on the Gateway", { text });
      await cli(["gateway", "call", "chat.send", "--json", "--timeout", "300000", "--params", JSON.stringify({ sessionKey: key, message: text, queueMode: "followup", idempotencyKey: randomUUID() })]);
      await pane.locator(".chat-queue__item", { hasText: text }).waitFor();
      await sleep(1_500);
    };
    await pane.locator(".chat-tool-row, .chat-tool-card, .chat-activity-group, [class*=chat-tool]").first().waitFor({ timeout: 180_000 });
    // Every status word the command card shows, sampled every 40 ms so that a short flash is caught too.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { proofLabels: string[] }).proofLabels = seen;
      setInterval(() => {
        const text = document.querySelector<HTMLElement>("openclaw-chat-pane.chat-pane-cache__pane--active")?.innerText ?? "";
        const word = text.split("\n").map((line) => /\b(failed|interrupted)\b/iu.exec(line)?.[1]?.toLowerCase()).find(Boolean) ?? "no failure word";
        if (seen.at(-1)?.split(" @")[0] !== word) {
          const at = [...document.querySelectorAll<HTMLElement>("openclaw-chat-pane.chat-pane-cache__pane--active *")].filter((node) => !node.children.length && /\b(failed|interrupted)\b/iu.test(node.textContent ?? ""));
          seen.push(`${word} @${Date.now()} ${at.map((node) => node.closest(".chat-activity-group, .chat-tool-msg-collapse")?.outerHTML ?? node.outerHTML).join("\n").slice(0, 2500)}`);
        }
      }, 40);
    });
    const labels = async () => { const all = await page.evaluate(() => (window as unknown as { proofLabels: string[] }).proofLabels); if (process.env.PROOF_DUMP) fs.appendFileSync(process.env.PROOF_DUMP, `LABELS ${JSON.stringify(all)}\n`); return all.map((word) => word.split(" @")[0]!); };
    return { page, pane, labels, composer, send, sendQueued, queueHere, shot, command: hold(id), requests: () => modelRequests.filter((request) => request.id === id) };
  };
  type Chat = Awaited<ReturnType<typeof open>>;
  const queueRow = (chat: Chat, text: string) => chat.pane.locator(".chat-queue__item", { hasText: text });
  const steerRow = async (chat: Chat, text: string) => { await queueRow(chat, text).locator(".chat-queue__steer").click(); log("user clicks Steer on the queue row", { text }); };
  // The row shows a short reason. A click opens the full text, as a user would do it.
  const openReasons = async (root: { locator: Chat["pane"]["locator"] }) => {
    const closed = root.locator('.chat-queue__reason[aria-expanded="false"]');
    for (let left = await closed.count(); left > 0; left -= 1) {
      const label = await closed.first().locator(".chat-queue__reason-label").textContent().catch(() => null);
      await closed.first().click({ timeout: 2_000 }).then(() => log("user opens the reason", { label }), () => undefined);
    }
  };
  const readNote = async (row: { locator: Chat["pane"]["locator"] }) => { await openReasons(row); return await row.locator(".chat-queue__reason-text").first().innerText(); };
  const visibleText = async (chat: Chat) => { await openReasons(chat.pane); return (await chat.pane.innerText()).replace(/\s+/gu, " "); };
  const seesNote = async (chat: Chat, text: string) => (await visibleText(chat)).includes(text);
  const record = (facts: Record<string, unknown>) => { results.push({ scenario, ...facts }); log("RESULT", facts); };
  const run = async (name: string, body: () => Promise<void>) => {
    if (wanted && !wanted.has(name)) return;
    scenario = name;
    rule = undefined;
    try { await body(); } catch (error) { failed = true; record({ error: String(error).slice(0, 600) }); }
  };
  const repaired = label !== "main";
  const QUEUED = "The message remains queued and hasn’t joined the current reply.";
  const INCOMPATIBLE = "The current reply can’t take this message, so it waits for the next turn.";
  const BUSY = "OpenClaw is still handling this message.";
  const REFUSED = "Couldn’t steer this message. It remains queued.";
  const ENDED = "The reply ended before the message could join it.";
  const NO_RUN = "There is no active reply to guide.";
  const UNAVAILABLE = "OpenClaw was restarting or suspended and couldn’t take this message.";
  const UNSURE = "so it isn’t clear yet whether this message joined the reply.";

  await run("3-queue-row-steer-waits", async () => {
    const chat = await open("queue-steer", "queue");
    await chat.queueHere("Use metric units. (note A)");
    await queueRow(chat, "(note A)").waitFor();
    await steerRow(chat, "(note A)");
    await sleep(6_000);
    const before = chat.requests().length;
    await chat.shot("3a-queue-row-steer-while-command-runs");
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await chat.shot("3b-after-command-finished");
    record({ modelRequestsWhileCommandRan: before, nextModelRequest: chat.requests().at(1) });
    await chat.page.close();
  });

  for (const [name, id, kind] of [
    ["4-queued-retry-response-lost", "queue-lost", "cut-before-response"],
    ["9-queued-retry-request-lost", "queue-unsent", "cut-before-request"],
  ] as const) await run(name, async () => {
    const chat = await open(id, "queue");
    await chat.queueHere("Use metric units. (note A)");
    const from = observed.length;
    rule = { kind };
    await steerRow(chat, "(note A)");
    const steers = () => observed.slice(from).filter(({ method }) => method === "chat.steerNow");
    await until("steer request", () => steers().length);
    const { runId } = steers()[0]!.params;
    const asked = () => observed.slice(from).filter(({ method, params }) => method !== "chat.steerNow" && Array.isArray(params.inputRunIds) && params.inputRunIds.includes(runId)).length;
    await sleep(12_000);
    const prefix = name.slice(0, 1);
    await chat.shot(`${prefix}a-after-reconnect`);
    const seen = { note: await seesNote(chat, UNSURE), steering: await seesNote(chat, "Steering…"), queuedRow: await queueRow(chat, "(note A)").count() };
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(1_500);
    await chat.shot(`${prefix}b-settled`);
    record({ gatewayGotTheRequest: kind === "cut-before-response", afterReconnect: seen, steerRequests: steers().length, historyReadsNamingTheRun: asked(), noteAfterDelivery: await seesNote(chat, UNSURE), requestsThatCarriedTheMessage: chat.requests().filter(({ corrections }) => corrections.includes("(note A)")).length, copiesInLastRequest: chat.requests().at(-1)?.corrections.length });
    await chat.page.close();
  });

  await run("6-gateway-refusal", async () => {
    const chat = await open("refused", "queue");
    await chat.queueHere("Use metric units. (note A)");
    await queueRow(chat, "(note A)").waitFor();
    rule = { kind: "foreign-session" };
    await steerRow(chat, "(note A)");
    await sleep(4_000);
    await chat.shot("6-gateway-refused-steer", "closed");
    await chat.shot("6b-reason-opened");
    record({ noteShown: await seesNote(chat, REFUSED), rowStillQueued: await queueRow(chat, "(note A)").count() });
    // The reason is open now. A second refusal must not open it again by itself.
    rule = { kind: "foreign-session" };
    await steerRow(chat, "(note A)");
    await sleep(4_000);
    await chat.shot("6c-refused-again", "closed");
    record({ afterSecondRefusal: { label: await queueRow(chat, "(note A)").locator(".chat-queue__reason-label").textContent(), opened: await queueRow(chat, "(note A)").locator(".chat-queue__reason-text").count() } });
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(1_500);
    record({ noteAfterDelivery: await seesNote(chat, REFUSED) });
    await chat.page.close();
  });

  await run("17-refusal-on-a-phone", async () => {
    const chat = await open("phone", "queue");
    await chat.page.setViewportSize({ width: 390, height: 760 });
    await chat.queueHere("Use metric units. (note A)");
    await queueRow(chat, "(note A)").waitFor();
    rule = { kind: "foreign-session" };
    failHistory = true;
    await steerRow(chat, "(note A)");
    await sleep(5_000);
    await chat.shot("17-refusal-on-a-phone", "closed");
    record({ buttonNamedWhy: await queueRow(chat, "(note A)").getByRole("button", { name: "Why?", exact: true }).count() });
    await openReasons(chat.pane);
    await chat.shot("17b-reason-opened");
    const note = queueRow(chat, "(note A)").locator(".chat-queue__reason-text");
    const clipped = await note.evaluate((node) => node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight);
    record({ note: await note.innerText(), clipped, steering: await seesNote(chat, "Steering…"), removeButton: await queueRow(chat, "(note A)").locator(".chat-queue__remove").isVisible() });
    failHistory = false;
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await chat.page.close();
  });

  await run("8-other-sender-refused", async () => {
    const chat = await open("other-sender", "queue");
    await chat.sendQueued("Use metric units. (note A)");
    await steerRow(chat, "(note A)");
    await sleep(4_000);
    await chat.shot("8-gateway-says-incompatible");
    record({ noteShown: await seesNote(chat, INCOMPATIBLE), rowStillQueued: await queueRow(chat, "(note A)").count() });
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ noteAfterDelivery: await seesNote(chat, INCOMPATIBLE) });
    await chat.page.close();
  });

  await run("7-refusals-stay-with-their-message", async () => {
    const chat = await open("reasons", "queue");
    for (const text of ["Use metric units. (note A)", "Add a chart. (note B)"]) await chat.queueHere(text);
    const seen: Record<string, boolean> = {};
    for (const [reason, row, note] of [["busy", "(note A)", BUSY], ["incompatible", "(note A)", INCOMPATIBLE], ["no_active_run", "(note A)", NO_RUN], ["target_ended", "(note A)", ENDED]] as const) {
      rule = { kind: "substitute", payload: { status: "queued", reason } };
      await steerRow(chat, row);
      await sleep(2_500);
      await chat.shot(`7-${reason}`);
      seen[reason] = await seesNote(chat, note);
    }
    await steerRow(chat, "(note B)");
    await sleep(3_000);
    await chat.shot("7-second-steer-keeps-first-note");
    const kept = await seesNote(chat, ENDED);
    await queueRow(chat, "(note A)").locator(".chat-queue__remove").click();
    await sleep(2_500);
    await chat.shot("7-cancelled-message-takes-its-note");
    record({ noteShown: seen, firstNoteKeptWhileSecondSteers: kept, noteAfterCancel: await seesNote(chat, ENDED) });
    chat.command.release();
    await until("reply", () => seesNote(chat, "I read (note B)"));
    await sleep(3_000);
    record({ modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("12-refusal-reply-lost", async () => {
    const chat = await open("refusal-lost", "queue");
    await chat.sendQueued("Use metric units. (note A)");
    const from = steerCalls();
    rule = { kind: "cut-before-response" };
    await steerRow(chat, "(note A)");
    await sleep(14_000);
    await chat.shot("12-explanation-after-reconnect");
    record({ explanationShown: await seesNote(chat, INCOMPATIBLE), unconfirmedShown: await seesNote(chat, UNSURE), rowStillQueued: await queueRow(chat, "(note A)").count(), automaticRepeats: steerCalls() - from - 1 });
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ noteAfterDelivery: await seesNote(chat, INCOMPATIBLE) });
    await chat.page.close();
  });

  await run("13-reply-stopped", async () => {
    const chat = await open("stopped", "queue");
    for (const text of ["Use metric units. [think 16s] (note A)", "Add a chart. (note B)"]) await chat.queueHere(text);
    for (const row of ["(note A)", "(note B)"]) { await steerRow(chat, row); await sleep(2_500); }
    await chat.shot("13a-both-accepted");
    const beforeStop = await seesNote(chat, ENDED);
    await chat.pane.getByRole("button", { name: /^Stop/u }).first().click();
    log("user clicks Stop");
    const pause = async (page: typeof chat.page) => {
      await page.locator(".chat-queue__paused").first().waitFor({ timeout: 15_000 });
      return {
        queue: (await page.locator(".chat-queue__paused-copy").first().innerText()).replace(/\s+/gu, " "),
        pausedRows: await page.locator(".chat-queue__state", { hasText: /^Paused$/u }).count(),
        reasons: await page.locator(".chat-queue__reason").count(),
      };
    };
    const afterStop = await pause(chat.page);
    await sleep(1_500);
    await chat.shot("13b-paused-by-stop");
    record({ noteBeforeStop: beforeStop, afterStop, requestsByThen: chat.requests().length });
    const fresh = await context.newPage();
    log("the person opens the chat on a new page");
    await fresh.goto(controlUiSessionUrl(baseUrl, "agent:main:stopped"));
    const onNewPage = await pause(fresh);
    await fresh.screenshot({ path: path.join(out, "13c-new-page.png") });
    record({ onNewPage, requestsByThen: chat.requests().length });
    await fresh.close();
    chat.command.release();
    await sleep(3_000);
    record({ rowsLeft: await chat.page.locator(".chat-queue__reason").count(), modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("27-refused-while-paused", async () => {
    const chat = await open("paused", "queue");
    await chat.queueHere("Use metric units. (note A)");
    await chat.pane.getByRole("button", { name: /^Stop/u }).first().click();
    log("user clicks Stop");
    const row = queueRow(chat, "(note A)");
    await chat.page.locator(".chat-queue__paused").first().waitFor({ timeout: 15_000 });
    const look = async () => ({ states: await row.locator(".chat-queue__state:not(button)").allInnerTexts(), reason: await row.locator(".chat-queue__reason").count() });
    const afterStop = await look();
    chat.command.release();
    await sleep(1_500);
    await chat.send("Build the yearly report. [report yearly]");
    await until("the next command", hold("yearly").started);
    const steer = row.locator(".chat-queue__steer");
    await steer.waitFor();
    await chat.shot("27a-paused-while-another-reply-runs", "closed");
    rule = { kind: "foreign-session" };
    await steerRow(chat, "(note A)");
    await row.locator(".chat-queue__reason").waitFor();
    await sleep(3_000);
    const refused = await look();
    await chat.shot("27b-refused-on-a-paused-row");
    record({ afterStop, refused, note: await readNote(row), steerRequests: steerCalls() });
    hold("yearly").release();
    await chat.page.close();
  });

  await run("28-answered-while-paused", async () => {
    const chat = await open("paused-answer", "queue");
    await chat.sendQueued("Use metric units. (note A)");
    await chat.pane.getByRole("button", { name: /^Stop/u }).first().click();
    log("user clicks Stop");
    const row = queueRow(chat, "(note A)");
    await chat.page.locator(".chat-queue__paused").first().waitFor({ timeout: 15_000 });
    const look = async () => ({ states: await row.locator(".chat-queue__state:not(button)").allInnerTexts(), reason: await row.locator(".chat-queue__reason").count() });
    const afterStop = await look();
    chat.command.release();
    await sleep(1_500);
    await chat.send("Build the yearly report. [report yearly-answer]");
    await until("the next command", hold("yearly-answer").started);
    await row.locator(".chat-queue__steer").waitFor();
    await steerRow(chat, "(note A)");
    await row.locator(".chat-queue__reason").waitFor();
    await sleep(5_000);
    const afterHistory = await look();
    await chat.shot("28-answered-while-paused");
    record({ afterStop, afterHistory, note: await readNote(row), steerRequests: steerCalls() });
    const fresh = await context.newPage();
    log("the person opens the chat on a new page");
    await fresh.goto(controlUiSessionUrl(baseUrl, "agent:main:paused-answer"));
    const freshRow = fresh.locator(".chat-queue__item", { hasText: "(note A)" });
    await freshRow.locator(".chat-queue__reason").waitFor({ timeout: 30_000 });
    const reopened = { states: await freshRow.locator(".chat-queue__state:not(button)").allInnerTexts(), note: await readNote(freshRow) };
    await fresh.screenshot({ path: path.join(out, "28b-reopened.png") });
    hold("yearly-answer").release();
    await until("the yearly report", () => chat.requests().some(({ outputs }) => outputs.length > 0) || seesNote(chat, "The report is ready"));
    await sleep(8_000);
    const afterReply = { paused: await fresh.locator(".chat-queue__state", { hasText: /^Paused$/u }).count(), corrections: chat.requests().flatMap(({ corrections }) => corrections) };
    await fresh.getByRole("button", { name: /^Resume/u }).first().click();
    log("user clicks Resume");
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ reopened, afterReply, afterResume: { paused: await fresh.locator(".chat-queue__state", { hasText: /^Paused$/u }).count(), reason: await fresh.locator(".chat-queue__reason").count() } });
    await fresh.close();
    await chat.page.close();
  });

  await run("29-reply-ends-while-paused", async () => {
    const chat = await open("paused-end", "queue");
    await chat.queueHere("Use metric units. (note A)");
    await chat.pane.getByRole("button", { name: /^Stop/u }).first().click();
    log("user clicks Stop");
    const row = queueRow(chat, "(note A)");
    await chat.page.locator(".chat-queue__paused").first().waitFor({ timeout: 15_000 });
    const look = async (item: typeof row) => ({ states: await item.locator(".chat-queue__state:not(button)").allInnerTexts(), steering: await item.getByText("Steering").count(), reason: await item.locator(".chat-queue__reason").count() });
    const afterStop = await look(row);
    chat.command.release();
    await sleep(1_500);
    await chat.send("Build the yearly report. [report yearly-end] [then the model fails]");
    await until("the next command", hold("yearly-end").started);
    hold("yearly-end").release();
    await until("the model request after the command", hold("yearly-end-failure").started);
    await steerRow(chat, "(note A)");
    await sleep(3_000);
    const whileItWaits = await look(row);
    await chat.shot("29a-steer-waits");
    hold("yearly-end-failure").release();
    await row.locator(".chat-queue__reason").waitFor({ timeout: 60_000 });
    await sleep(4_000);
    const afterHistory = await look(row);
    await chat.shot("29b-reply-ended");
    record({ afterStop, whileItWaits, afterHistory, note: await readNote(row), steerRequests: steerCalls() });
    const fresh = await context.newPage();
    log("the person opens the chat on a new page");
    await fresh.goto(controlUiSessionUrl(baseUrl, "agent:main:paused-end"));
    const freshRow = fresh.locator(".chat-queue__item", { hasText: "(note A)" });
    await freshRow.locator(".chat-queue__reason").waitFor({ timeout: 30_000 });
    const reopened = { ...(await look(freshRow)), note: await readNote(freshRow) };
    await fresh.screenshot({ path: path.join(out, "29c-reopened.png") });
    await sleep(5_000);
    const beforeResume = chat.requests().flatMap(({ corrections }) => corrections);
    await fresh.getByRole("button", { name: /^Resume/u }).first().click();
    log("user clicks Resume");
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ reopened, beforeResume, afterResume: { rows: await fresh.locator(".chat-queue__item").count(), requestsWithTheMessage: modelRequests.filter(({ id, corrections }) => id === "yearly-end" && corrections.includes("(note A)")).length } });
    await fresh.close();
    await chat.page.close();
  });

  await run("18-answered-while-history-fails", async () => {
    const chat = await open("no-history", "queue");
    await chat.sendQueued("Use metric units. (note A)");
    failHistory = true;
    const from = steerCalls();
    await steerRow(chat, "(note A)");
    await sleep(5_000);
    await chat.shot("18-answered-while-history-fails");
    record({ noteShown: await seesNote(chat, INCOMPATIBLE), steerButton: await queueRow(chat, "(note A)").locator(".chat-queue__steer").count(), steerRequests: steerCalls() - from });
    failHistory = false;
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ noteAfterDelivery: await seesNote(chat, INCOMPATIBLE), modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("15-late-request", async () => {
    const chat = await open("late", "queue");
    await chat.queueHere("Use metric units. [think 10s] (note A)");
    rule = { kind: "late" };
    await steerRow(chat, "(note A)");
    chat.command.release();
    await until("the message starts its own turn", () => chat.requests().some(({ corrections }) => corrections.length > 0));
    await sleep(1_000);
    deliverLate!();
    await sleep(2_500);
    await chat.shot("15-late-request");
    record({ noteShown: await seesNote(chat, QUEUED), text: (await visibleText(chat)).slice(-400) });
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ noteAfterDelivery: await seesNote(chat, QUEUED), modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("16-two-refusals", async () => {
    const chat = await open("two-notes", "queue");
    for (const text of ["Use metric units. (note A)", "Add a chart. (note B)", "Use blue. (note C)"]) await chat.sendQueued(text);
    for (const row of ["(note A)", "(note B)", "(note C)"]) { await steerRow(chat, row); await sleep(2_500); }
    const notes = async () => (await visibleText(chat)).split(INCOMPATIBLE).length - 1;
    const shownNotes = await notes();
    await chat.shot("16a-three-refused-messages");
    await queueRow(chat, "(note A)").locator(".chat-queue__remove").click();
    log("user removes the first message");
    await sleep(2_500);
    const afterCancel = await notes();
    await chat.shot("16b-first-message-removed");
    record({ notes: shownNotes, notesAfterRemovingOne: afterCancel });
    chat.command.release();
    await until("reply", () => seesNote(chat, "(note C)."));
    await sleep(3_000);
    await chat.shot("16c-delivered");
    record({ notesAfterDelivery: await notes(), modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("19-gateway-is-being-replaced", async () => {
    const chat = await open("draining", "queue");
    await chat.sendQueued("Use metric units. (note A)");
    const drain = JSON.parse(await cli(["gateway", "call", "gateway.suspend.prepare", "--json", "--params", JSON.stringify({ requestId: "proof-drain", terminalPolicy: "preserve", drain: true })]));
    log("the Gateway stops taking new work", { status: drain.status });
    const from = steerCalls();
    await steerRow(chat, "(note A)");
    await sleep(6_000);
    await chat.shot("19a-gateway-is-being-replaced");
    const row = queueRow(chat, "(note A)");
    record({ note: await readNote(row), steerButton: await row.locator(".chat-queue__steer").count(), steerRequests: steerCalls() - from });
    await cli(["gateway", "call", "gateway.suspend.resume", "--json", "--params", JSON.stringify({ suspensionId: drain.suspensionId })]);
    log("the Gateway takes work again");
    await sleep(3_000);
    record({ noteAfterResume: await readNote(row) });
    const other = await context.newPage();
    await other.goto(controlUiSessionUrl(baseUrl, "agent:main:draining"));
    await other.locator(".chat-queue__item", { hasText: "(note A)" }).locator(".chat-queue__steer").click();
    log("the person clicks Steer for the same message in another window");
    await other.locator(".chat-queue__reason", { hasText: "Waits for next turn" }).waitFor({ timeout: 20_000 });
    await sleep(3_000);
    await chat.shot("19b-newer-outcome-in-the-first-window");
    record({ firstWindow: await readNote(row), otherWindow: await readNote(other) });
    await other.close();
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ noteAfterDelivery: (await seesNote(chat, UNAVAILABLE)) || (await seesNote(chat, INCOMPATIBLE)), modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("21-same-result-again", async () => {
    const chat = await open("same-result", "queue");
    await chat.sendQueued("Use metric units. (note A)");
    const row = queueRow(chat, "(note A)");
    const note = () => readNote(row);
    await steerRow(chat, "(note A)");
    await sleep(3_000);
    const recorded = await note();
    const drain = JSON.parse(await cli(["gateway", "call", "gateway.suspend.prepare", "--json", "--params", JSON.stringify({ requestId: "proof-drain-2", terminalPolicy: "preserve", drain: true })]));
    log("the Gateway stops taking new work", { status: drain.status });
    await steerRow(chat, "(note A)");
    await sleep(4_000);
    const refused = await note();
    await chat.shot("21a-refused-after-an-older-result");
    await cli(["gateway", "call", "gateway.suspend.resume", "--json", "--params", JSON.stringify({ suspensionId: drain.suspensionId })]);
    log("the Gateway takes work again");
    const other = await context.newPage();
    await other.goto(controlUiSessionUrl(baseUrl, "agent:main:same-result"));
    await other.locator(".chat-queue__item", { hasText: "(note A)" }).locator(".chat-queue__steer").click();
    log("the person clicks Steer for the same message in another window");
    await sleep(5_000);
    await chat.shot("21b-same-result-from-another-window");
    record({ recorded, refused, firstWindowAfterRetry: await note(), otherWindow: await readNote(other) });
    await other.close();
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ noteAfterDelivery: (await seesNote(chat, UNAVAILABLE)) || (await seesNote(chat, INCOMPATIBLE)), modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("22-lost-request-after-an-older-result", async () => {
    const chat = await open("lost-again", "queue");
    await chat.sendQueued("Use metric units. (note A)");
    const row = queueRow(chat, "(note A)");
    await steerRow(chat, "(note A)");
    await sleep(3_000);
    rule = { kind: "cut-before-request" };
    await steerRow(chat, "(note A)");
    await sleep(14_000);
    await chat.shot("22-lost-request-after-an-older-result");
    record({ note: await readNote(row), rowStillQueued: await row.count() });
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ noteAfterDelivery: (await seesNote(chat, UNSURE)) || (await seesNote(chat, INCOMPATIBLE)), modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("23-answer-and-history-lost", async () => {
    const chat = await open("both-lost", "queue");
    await chat.sendQueued("Use metric units. (note A)");
    const row = queueRow(chat, "(note A)");
    await steerRow(chat, "(note A)");
    await sleep(3_000);
    const recorded = await readNote(row);
    await row.locator(".chat-queue__reason").click();
    failHistory = true;
    const from = steerCalls();
    rule = { kind: "cut-before-response" };
    await steerRow(chat, "(note A)");
    await sleep(10_000);
    await chat.shot("23-answer-and-history-lost");
    record({ recorded, whileHistoryFails: await readNote(row), steerButton: await row.locator(".chat-queue__steer").count() });
    // The failed subscription also stops live updates, so the page is loaded again once history works.
    failHistory = false;
    await chat.page.reload();
    await row.waitFor();
    await sleep(3_000);
    record({ afterHistoryRecovers: await readNote(row) });
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ steerRequests: steerCalls() - from, noteAfterDelivery: (await seesNote(chat, UNSURE)) || (await seesNote(chat, INCOMPATIBLE)), modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("24-busy-after-an-older-result", async () => {
    const chat = await open("older-result", "queue");
    const long = "Use metric units, round every total to whole numbers, list the regions in the same order as last month, and put the names of the reviewers under the last table. (note A)";
    await chat.sendQueued(long);
    const row = queueRow(chat, "(note A)");
    const height = () => row.evaluate((node) => node.getBoundingClientRect().height);
    const lines = () => row.locator(".chat-queue__text").evaluate((node) => Math.round(node.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(node).lineHeight)));
    const before = { rowHeight: await height(), linesShown: await lines() };
    await chat.shot("24a-long-message-before", "closed");
    await steerRow(chat, "(note A)");
    await sleep(3_000);
    record({ before, withReason: { rowHeight: await height(), linesShown: await lines() } });
    await chat.shot("24b-long-message-with-a-reason", "closed");
    const recorded = await readNote(row);
    rule = { kind: "substitute", payload: { status: "queued", reason: "busy" } };
    await steerRow(chat, "(note A)");
    await sleep(4_000);
    await chat.shot("24c-busy-after-an-older-result");
    record({ recorded, answer: "busy", noteAfterHistory: await readNote(row), steerButton: await row.locator(".chat-queue__steer").count() });
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    await sleep(2_000);
    record({ noteAfterDelivery: (await seesNote(chat, BUSY)) || (await seesNote(chat, INCOMPATIBLE)), modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("25-connection-closes-before-the-request", async () => {
    const chat = await open("not-sent", "queue");
    await chat.sendQueued("Use metric units. (note A)");
    const row = queueRow(chat, "(note A)");
    const from = steerCalls();
    // The socket starts to close right before the click, before the page has noticed it.
    await chat.page.evaluate(`for (const socket of window.proofSockets) Object.defineProperty(socket, "readyState", { configurable: true, get: () => WebSocket.CLOSING })`);
    log("the page's socket reports that it is closing");
    await steerRow(chat, "(note A)");
    await sleep(1_000);
    const buttons = { steer: await row.locator(".chat-queue__steer").count(), remove: await row.locator(".chat-queue__remove").count() };
    await chat.shot("25-not-sent");
    record({ steerRequests: steerCalls() - from, steering: await seesNote(chat, "Steering…"), note: await readNote(row), buttons });
    await chat.page.reload();
    await row.waitFor();
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    record({ modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("26-waits-for-background-work", async () => {
    const chat = await open("background", "queue");
    backgroundWait = true;
    await chat.sendQueued("Use metric units. (note A)");
    const row = queueRow(chat, "(note A)");
    const WAIT = "Waiting for background work to finish";
    await row.getByText(WAIT).waitFor();
    const look = async () => ({ rowHeight: await row.evaluate((node) => node.getBoundingClientRect().height), waitStatus: await row.getByText(WAIT).isVisible(), reason: await row.locator(".chat-queue__reason").count() });
    const before = await look();
    await chat.shot("26a-waits-for-background-work", "closed");
    rule = { kind: "foreign-session" };
    await steerRow(chat, "(note A)");
    await row.locator(".chat-queue__reason").waitFor();
    await sleep(3_000);
    const refused = await look();
    await chat.shot("26b-refused-closed", "closed");
    await chat.page.setViewportSize({ width: 390, height: 760 });
    await sleep(500);
    const phone = await look();
    await chat.shot("26d-refused-on-a-phone", "closed");
    await chat.page.setViewportSize({ width: 1180, height: 760 });
    await chat.shot("26c-refused-opened");
    record({ before, refused, phone, note: await readNote(row) });
    backgroundWait = false;
    chat.command.release();
    await until("reply", () => seesNote(chat, "Understood. I read (note A)."));
    record({ modelRequests: chat.requests() });
    await chat.page.close();
  });

  await run("20-layout-stays-still", async () => {
    const chat = await open("layout", "queue", { history: 150 });
    await chat.page.addInitScript({ content: `{
      const shifts = [];
      const box = (rect) => [rect.x, rect.y, rect.width, rect.height].map(Math.round);
      const add = (entries) => {
        for (const entry of entries) shifts.push({ value: entry.value, at: Math.round(entry.startTime), afterInput: entry.hadRecentInput, sources: entry.sources.slice(0, 5).map(({ node, previousRect, currentRect }) => ({ node: node instanceof Element ? node.tagName.toLowerCase() + "." + (node.getAttribute("class") ?? "") : node?.nodeName, from: box(previousRect), to: box(currentRect) })) });
      };
      const observer = new PerformanceObserver((list) => add(list.getEntries()));
      observer.observe({ type: "layout-shift", buffered: true });
      window.proofShifts = () => { add(observer.takeRecords()); return shifts.splice(0); };
    }` });
    const shifts = () => chat.page.evaluate(() => (Reflect.get(window, "proofShifts") as () => { value: number }[])());
    const total = (list: { value: number }[]) => list.reduce((sum, { value }) => sum + value, 0);
    const go = async (pathname: string) => {
      await chat.page.evaluate((to) => { history.pushState(null, "", to); window.dispatchEvent(new PopStateEvent("popstate")); }, pathname);
      log("in-app navigation", { to: pathname.split("?")[0]!.split("/")[1] });
    };
    await chat.sendQueued("Use metric units. (note A)");
    await chat.queueHere("Add a chart. (note B)");
    await steerRow(chat, "(note A)");
    await sleep(3_000);
    for (const width of [400, 820, 1280]) {
      await chat.page.setViewportSize({ width, height: 900 });
      await chat.page.reload();
      await (repaired ? queueRow(chat, "(note A)").locator(".chat-queue__reason") : queueRow(chat, "(note A)")).waitFor();
      await sleep(5_000);
      const load = await shifts();
      rule = { kind: "foreign-session" };
      await steerRow(chat, "(note B)");
      if (repaired) await queueRow(chat, "(note B)").locator(".chat-queue__reason", { hasText: "Couldn’t steer" }).waitFor();
      await sleep(2_000);
      const noteArrives = await shifts();
      await chat.shot(`20-${width}`, "closed");
      const heights = await chat.pane.locator(".chat-queue__item").evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
      const chatUrl = new URL(chat.page.url());
      await go("/usage");
      await chat.pane.waitFor({ state: "hidden" });
      await sleep(3_000);
      const leave = await shifts();
      await go(`${chatUrl.pathname}${chatUrl.search}`);
      await (repaired ? queueRow(chat, "(note A)").locator(".chat-queue__reason") : queueRow(chat, "(note A)")).waitFor();
      await sleep(5_000);
      const back = await shifts();
      const reachable: Record<string, boolean> = {};
      for (const text of ["(note A)", "(note B)"]) for (const control of ["steer", "remove"]) {
        const button = queueRow(chat, text).locator(`.chat-queue__${control}`);
        if (await button.count()) reachable[`${control} ${text}`] = await button.evaluate((node) => { const box = node.getBoundingClientRect(); const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2); return box.width > 0 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && Boolean(hit && (node.contains(hit) || hit.contains(node))); });
      }
      await chat.shot(`20-${width}-back`, "closed");
      log("layout shifts", { width, load, noteArrives, leave, back });
      record({ width, shift: { initialLoad: total(load), noteArrives: total(noteArrives), leaveForUsage: total(leave), returnToChat: total(back) }, rowHeights: heights, notesAfterReturn: await chat.pane.locator(".chat-queue__reason").evaluateAll((all) => all.map((node) => node.querySelector(".chat-queue__reason-label")?.textContent)), reachable, reasonsOpened: await (async () => { await openReasons(chat.pane); await sleep(500); await chat.shot(`20-${width}-opened`); return { texts: await chat.pane.locator(".chat-queue__reason-text").allInnerTexts(), shift: total(await shifts()) }; })() });
    }
    chat.command.release();
    await until("reply", () => seesNote(chat, "(note B)."));
    await chat.page.close();
  });

  await context.close();
} catch (error) {
  failed = true;
  console.error(error);
  console.error(instance.stderr.slice?.(-20) ?? "");
} finally {
  await browser.close();
  await instance.cleanup().catch((error) => { failed = true; console.error("cleanup", error); });
  model.closeAllConnections();
  await new Promise((resolve) => model.close(resolve));
  log("stopped", { gatewayChildLeft: Boolean(instance.child) });
  fs.writeFileSync(path.join(out, "videos.json"), JSON.stringify(videos));
  fs.writeFileSync(path.join(out, "trace.json"), JSON.stringify({ label, commit, results, trace }, null, 2));
  await sleep(500);
  fs.rmSync(holds, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
