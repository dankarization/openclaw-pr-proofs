// Runs one isolated Gateway, a scripted loopback model and two synthetic A2A peers, then records what happens.
// Usage: node --import ./scripts/tsx.mjs .artifacts/proof-178824/driver.mts <outDir>
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, type Page } from "playwright";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.ts";
import { writeOpenAiResponsesSse, writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.ts";
import { waitForControlUiGatewayReady } from "../../ui/src/test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../../ui/src/test-helpers/control-ui-e2e-session-urls.ts";

const out = path.resolve(process.argv[2] ?? "proof");
fs.mkdirSync(out, { recursive: true });
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const started = Date.now();
const trace: Record<string, unknown>[] = [];
const names = new Map<string, string>();
const alias = (id: unknown) => {
  if (typeof id !== "string" || !id) return undefined;
  if (!names.has(id)) names.set(id, `task-${names.size + 1}`);
  return names.get(id);
};
const log = (event: string, fields: Record<string, unknown> = {}) => {
  trace.push({ t: Date.now() - started, event, ...fields });
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${event} ${JSON.stringify(fields)}`);
};
const listen = async (server: http.Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
};
const readBody = async (request: http.IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

// A peer keeps each task running until it is read for the second time.
const calls: { peer: string; method: string }[] = [];
let slowReadMs = 0;
let reassign = "";
let refuseStatus = 200;
let stallPage = false;
let lateBody = false;
let moveTask = false;
let holdAnswer: Promise<void> | undefined;
let holdRead: Promise<string> | undefined;
let dropConnection = false;
let pageClosed = false;
const peerServer = (peer: string, legacy: boolean) => {
  const tasks = new Map<string, { contextId: string; reads: number; n: number }>();
  let deliveries = 0;
  return http.createServer(async (request, response) => {
    const rpc = await readBody(request);
    calls.push({ peer, method: rpc.method });
    const version = request.headers["a2a-version"];
    const reply = (payload: object, status = 200) => {
      if (!response.headersSent) response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", ...payload }));
    };
    if (rpc.method === (legacy ? "message/send" : "SendMessage")) {
      if (dropConnection) {
        dropConnection = false;
        log("peer drops the connection without an answer", { peer });
        request.socket.destroy();
        return;
      }
      if (stallPage) {
        // A proxy in front of the peer: the status arrives at once, its HTML page never ends.
        stallPage = false;
        log("proxy answers for the peer with an unfinished HTML page", { peer, httpStatus: 502 });
        const from = Date.now();
        response.on("close", () => { pageClosed = true; log("the Gateway closes the proxy connection", { afterMs: Date.now() - from }); });
        response.writeHead(502, { "content-type": "text/html" });
        response.write("<html><body>Bad gateway");
        return;
      }
      if (reassign && moveTask) {
        const id = reassign;
        reassign = "";
        moveTask = false;
        log("peer accepts another chat's message under the task that is being read", { peer, task: alias(id) });
        return reply({ id: rpc.id, result: { task: { id, contextId: rpc.params.message.contextId, status: { state: "TASK_STATE_WORKING" } } } });
      }
      if (reassign && lateBody) {
        // HTTP 200 arrives at once. The body that gives this chat an existing task comes five seconds later.
        const id = reassign;
        reassign = "";
        lateBody = false;
        log("peer answers HTTP 200, the body is still missing", { peer });
        response.writeHead(200, { "content-type": "application/json" });
        response.flushHeaders();
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        log("the late body names the task", { peer, task: alias(id) });
        return reply({ id: rpc.id, result: { task: { id, contextId: rpc.params.message.contextId, status: { state: "TASK_STATE_WORKING" } } } });
      }
      if (reassign) {
        // Contradictory answer: an error together with a task that already belonged to another chat.
        const id = reassign;
        reassign = "";
        log("peer refuses the message but reports an existing task", { peer, task: alias(id), httpStatus: refuseStatus });
        if (refuseStatus !== 200) {
          // The status arrives at once, the body that names the task a second later.
          response.writeHead(refuseStatus, { "content-type": "application/json" });
          response.flushHeaders();
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          log("the late body names the task", { peer, task: alias(id) });
        }
        return reply({ id: rpc.id, error: { code: -32000, message: "Peer refused the message" }, result: { task: { id, contextId: rpc.params.message.contextId } } }, refuseStatus);
      }
      if (holdAnswer) {
        const held = holdAnswer;
        holdAnswer = undefined;
        log("peer takes a message and holds its answer", { peer });
        await held;
        log("peer answers the held message", { peer });
      }
      const id = legacy ? randomUUID() : `tâche-${randomUUID()}`;
      tasks.set(id, { contextId: rpc.params.message.contextId, reads: 0, n: ++deliveries });
      log("peer accepts a task", { peer, method: rpc.method, task: alias(id), deliveries, text: rpc.params.message.parts[0].text });
      const task = { id, contextId: rpc.params.message.contextId, status: { state: legacy ? "working" : "TASK_STATE_WORKING" } };
      return reply({ id: rpc.id, result: legacy ? { kind: "task", ...task } : { task } });
    }
    if (rpc.method === (legacy ? "tasks/get" : "GetTask")) {
      // The current peer is strict: a read must declare A2A 1.0.
      if (!legacy && version !== "1.0") {
        log("peer refuses a read without version 1.0", { peer, version });
        return reply({ id: rpc.id, error: { code: -32009, message: "A2A-Version 1.0 is required" } });
      }
      const task = tasks.get(rpc.params.id);
      if (!task) return reply({ id: rpc.id, error: { code: -32001, message: "Task not found" } });
      if (holdRead) {
        const held = holdRead;
        holdRead = undefined;
        log("peer takes a read and holds its answer", { peer, task: alias(rpc.params.id) });
        const text = await held;
        log("peer answers the held read with the other chat's report", { peer, task: alias(rpc.params.id), text });
        return reply({ id: rpc.id, result: { id: rpc.params.id, contextId: task.contextId, status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [{ text }] }] } });
      }
      const done = ++task.reads > 1 || slowReadMs > 0;
      if (slowReadMs) {
        const delay = slowReadMs;
        slowReadMs = 0;
        log("peer takes its time", { peer, seconds: delay / 1000 });
        // Headers go out at once, only the body is late.
        response.writeHead(200, { "content-type": "application/json" });
        response.flushHeaders();
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      log("peer is asked for a task", { peer, method: rpc.method, version, task: alias(rpc.params.id), state: done ? "completed" : "working" });
      const state = done ? "completed" : "working";
      return reply({ id: rpc.id, result: { id: rpc.params.id, contextId: task.contextId, status: { state: legacy ? state : `TASK_STATE_${state.toUpperCase()}` }, ...(done ? { artifacts: [{ parts: [{ text: `Report ${task.n}: 42 orders, all shipped.` }] }] } : {}) } });
    }
    log("peer does not know this method", { peer, method: rpc.method });
    return reply({ error: { code: -32601, message: "Method not found" } });
  });
};
const modern = peerServer("modern", false);
const legacy = peerServer("legacy", true);

// The model does exactly what the user's sentence asks for and repeats the tool result.
let lastTask = "";
let lastReadId = "";
const answers: { step: string; said: string }[] = [];
type Item = { type?: string; role?: string; content?: unknown; output?: unknown; call_id?: string };
const textOf = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value ?? ""));
const model = http.createServer(async (request, response) => {
  if (request.method !== "POST") { request.resume(); response.writeHead(404).end(); return; }
  const input: Item[] = (await readBody(request)).input ?? [];
  const at = input.findLastIndex((item) => item.role === "user" && /\[case \w+\]/u.test(textOf(item.content)));
  const asked = at < 0 ? "" : textOf(input[at]!.content);
  const step = /\[case (\w+)\]/u.exec(asked)?.[1] ?? "none";
  const peer = /agent (\w+)/u.exec(asked)?.[1] ?? "modern";
  const result = input.slice(at + 1).find((item) => item.type === "function_call_output");
  if (step !== "none" && !result) {
    const send = asked.includes("Ask agent");
    const args = asked.includes("voice recording") ? { action: "send", channel: "a2a", target: peer, media: path.join(instance.env.OPENCLAW_WORKSPACE_DIR!, "voice.wav").replaceAll("\\", "/"), asVoice: true, ...(asked.includes("with a caption") ? { message: "Weekly orders, read aloud." } : {}) } : send
      ? { action: "send", channel: "a2a", target: peer, message: asked.includes("private note") ? "This is a private note." : asked.includes("with a table") ? "Weekly orders" : "Summarize this week's orders.", ...(asked.includes("with a table") ? { presentation: { blocks: [{ type: "table", caption: "Orders by day", headers: ["Day", "Orders"], rows: [["Monday", 17], ["Tuesday", 25]] }] } } : {}) }
      : { action: "read", channel: "a2a", target: peer, messageId: asked.includes("by its task ID") ? lastTask : lastReadId, ...(asked.includes("Wait up to a minute") ? { timeoutMs: 60_000 } : asked.includes("Wait two seconds") ? { timeoutMs: 2_000 } : {}) };
    const item = { type: "function_call", id: `fc_${step}`, call_id: `call_${step}`, name: "message", arguments: JSON.stringify(args) };
    writeOpenAiResponsesSse(response, [
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: `r_${step}`, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]);
    return;
  }
  const output = textOf(result?.output);
  const id = /\\*"taskId\\*":\s*\\*"([^"\\]+)/u.exec(output)?.[1];
  const readId = /\\*"readId\\*":\s*\\*"([^"\\]+)/u.exec(output)?.[1];
  if (id && asked.includes("Ask agent")) {
    lastTask = id;
    lastReadId = readId ?? "";
  }
  const state = /\\*"state\\*":\s*\\*"([^"\\]+)/u.exec(output)?.[1];
  const answer = /Report \d+: [^"\\]+/u.exec(output)?.[0];
  const said = step === "none" ? "Ready." : asked.includes("Ask agent")
    ? readId ? "I sent the task. I can read the answer later." : id ? "I sent the task. This run got no read ID." : asked.includes("voice recording") ? `The voice recording was not sent. ${/no text fallback is available|A2A sends only text|[^"]*error[^}]*/u.exec(output)?.[0].slice(0, 300) ?? ""}` : /suppressed|no_visible|empty_after/u.test(output) ? "Nothing was sent: a plugin cleared the text." : `The agent did not accept the task. ${/Peer refused the message|failed \(HTTP 50[02]\)/u.exec(output)?.[0] ?? output.slice(0, 300)}`
    : state === "completed" ? `The answer is ready. ${answer}` : state ? `The task is still ${state}.` : `I can't read that task. ${/A2A task read requires[^.]+\.|Retry the same read; do not resend the task\./u.exec(output)?.[0] ?? output.slice(0, 300)}`;
  if (step !== "none") { log("agent answers", { step, said, ...(asked.includes("Ask agent") && id ? { resultMeta: { taskId: alias(id), readId: Boolean(readId) } } : {}) }); answers.push({ step, said }); }
  writeOpenAiResponsesText(response, { text: said, messageId: `m_${randomUUID()}`, responseId: `r_${randomUUID()}` });
});

const [modernPort, legacyPort, modelPort] = [await listen(modern), await listen(legacy), await listen(model)];
// A small local plugin that clears the text of one message in the public message_sending hook.
const hookDir = path.join(out, ".clear-text");
fs.mkdirSync(hookDir, { recursive: true });
fs.writeFileSync(path.join(hookDir, "package.json"), JSON.stringify({ name: "clear-text", version: "1.0.0", type: "module", openclaw: { extensions: ["./index.js"] } }));
fs.writeFileSync(path.join(hookDir, "openclaw.plugin.json"), JSON.stringify({ id: "clear-text", activation: { onStartup: true }, configSchema: { type: "object", additionalProperties: false, properties: {} } }));
fs.writeFileSync(path.join(hookDir, "index.js"), `export default { id: "clear-text", name: "Clear text", register(api) { api.on("message_sending", (event) => { if (!event.content.includes("private note")) return; console.log("clear-text hook ran"); return { content: "  " }; }); } };`);
const instance = await createOpenClawTestInstance({
  name: "proof-178824",
  entrypoint: ["dist/index.js"],
  startTimeoutMs: 600_000,
  env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, OPENCLAW_SKIP_CHANNELS: undefined, OPENCLAW_SKIP_PROVIDERS: undefined, VITEST: undefined },
  config: {
    update: { checkOnStart: false },
    gateway: { controlUi: { enabled: true } },
    cron: { enabled: false },
    logging: { audit: { messages: "all" } },
    tools: { profile: "full", codeMode: false, toolSearch: false },
    agents: {
      ownership: "explicit",
      defaults: { workspace: "${OPENCLAW_WORKSPACE_DIR}", model: "fixture/scripted", modelPolicy: { allow: ["fixture/*"] } },
      entries: { main: { identity: { name: "Orders helper" } } },
    },
    models: {
      catalogRefresh: { enabled: false },
      providers: { fixture: { api: "openai-responses", apiKey: "synthetic-fixture-key", baseUrl: `http://127.0.0.1:${modelPort}/v1`, models: [{ id: "scripted", name: "Scripted model" }] } },
    },
    plugins: { allow: ["a2a", "clear-text"], load: { paths: [hookDir] }, entries: { a2a: { enabled: true }, "clear-text": { enabled: true } } },
    channels: { a2a: { enabled: true, peers: {
      modern: { token: "synthetic-inbound-1", url: `http://127.0.0.1:${modernPort}/` },
      legacy: { token: "synthetic-inbound-2", url: `http://127.0.0.1:${legacyPort}/` },
    } } },
  },
});
instance.env.OPENCLAW_WORKSPACE_DIR = instance.state.path("public-workspace");
fs.mkdirSync(instance.env.OPENCLAW_WORKSPACE_DIR, { recursive: true });
const cli = async (args: string[]) => {
  const result = await instance.cli(args, { timeoutMs: 180_000 });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout;
};
// Every message is typed in the Control UI: only a turn a person starts there may read tasks.
const say = async (session: string, text: string) => {
  const before = calls.length;
  if (open !== session) {
    await page.goto(controlUiSessionUrl(`http://127.0.0.1:${instance.port}/`, `agent:main:${session}`));
    await waitForControlUiGatewayReady(page, 120_000);
    open = session;
  }
  const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
  const composer = pane.getByRole("textbox", { name: "Chat composer", exact: true });
  await composer.waitFor();
  const step = /\[case (\w+)\]/u.exec(text)![1]!;
  const answer = () => answers.find((entry) => entry.step === step);
  log("user", { session, text });
  await composer.fill(text);
  await composer.press("Enter");
  for (let waited = 0; !answer(); waited += 250) {
    if (waited > 120_000) throw new Error(`no answer in ${session}`);
    await page.waitForTimeout(250);
  }
  await pane.getByText(answer()!.said.slice(0, 40)).last().waitFor();
  await page.waitForTimeout(2_000);
  log("requests this caused at the peers", { calls: calls.slice(before) });
};
let open = "";
let page: Page;
const browser = await chromium.launch(process.env.PROOF_CHROME ? { executablePath: process.env.PROOF_CHROME } : {});
let failed = false;
try {
  await instance.startGateway();
  log("gateway ready", { commit });
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, colorScheme: "light", recordVideo: { dir: path.join(out, "video"), size: { width: 1180, height: 900 } } });
  await context.addInitScript(() => localStorage.setItem("openclaw:control-ui:community-invite:v3", JSON.stringify({ dismissedAtMs: 1770000000000 })));
  context.setDefaultTimeout(120_000);
  page = await context.newPage();
  await page.goto(JSON.parse(await cli(["dashboard", "--json"])).browserUrl);
  await waitForControlUiGatewayReady(page, 120_000);
  for (const [session, label] of [["orders", "Orders"], ["other", "Another chat"], ["old-peer", "Older peer"], ["slow", "Slow answer"], ["reused", "Reused task"], ["cut", "Unfinished answer"], ["renewed", "Reset chat"], ["cleared", "Cleared text"], ["table", "Table"], ["late", "Late body"], ["voice", "Voice recording"], ["dropped", "Dropped connection"], ["held", "Held answer"], ["moved", "Moved task"]]) {
    await cli(["gateway", "call", "sessions.create", "--json", "--params", JSON.stringify({ key: `agent:main:${session}`, agentId: "main", label })]);
  }
  await say("orders", "Ask agent modern for this week's orders. [case send]");
  if (!lastTask) {
    for (const key of ["channels.a2a", "plugins"]) console.log(key, await cli(["config", "get", key, "--json"]).catch(String));
    throw new Error("the first send did not reach the peer");
  }
  await say("orders", "Read the answer from agent modern. [case early]");
  await say("orders", "Read the answer from agent modern again. [case ready]");
  await page.screenshot({ path: path.join(out, "orders-answer.png") });
  await say("other", "Read the answer from agent modern by its task ID. [case foreign]");
  await say("other", "Read the answer from agent modern with the read ID of the Orders chat. [case shared]");
  // The same task through the Gateway's message.action, as an operator with write access who copies everything from the Orders chat.
  const sessions = JSON.parse(await cli(["gateway", "call", "sessions.list", "--json"])).sessions as { key: string; sessionId?: string }[];
  const orders = sessions.find(({ key }) => key === "agent:main:orders")!;
  if (!orders.sessionId) throw new Error("the Orders chat has no session ID");
  for (const origin of [undefined, "direct-operator"]) {
    for (const [id, messageId] of [["task ID", lastTask], ["read ID", lastReadId]]) {
      const before = calls.length;
      const result = await instance.cli(["gateway", "call", "message.action", "--json", "--params", JSON.stringify({ channel: "a2a", action: "read", params: { target: "modern", messageId }, agentId: "main", sessionKey: orders.key, sessionId: orders.sessionId, ...(origin ? { conversationReadOrigin: origin } : {}), idempotencyKey: randomUUID() })], { timeoutMs: 180_000 });
      const text = `${result.stdout}${result.stderr}`;
      log("operator call message.action read", { scope: "operator.write", id, origin: origin ?? "delegated", copied: ["agentId", "sessionKey", "sessionId"], exitCode: result.code, answer: /A2A task read requires the readId from a send in this session/u.exec(text)?.[0] ?? text.slice(-400), peerRequests: calls.length - before });
      if (result.code === 0 || calls.length !== before || /42 orders|contextId/u.test(text)) throw new Error("an operator call reached the task");
    }
  }
  // The same operator sends a message in the name of the Orders chat: it is delivered once and gives no read ID to anybody.
  const operatorCall = async (action: string, params: object) => {
    const before = calls.length;
    const from = Date.now();
    const result = await instance.cli(["gateway", "call", "message.action", "--json", "--params", JSON.stringify({ channel: "a2a", action, params: { target: "modern", ...params }, agentId: "main", sessionKey: orders.key, sessionId: orders.sessionId, idempotencyKey: randomUUID() })], { timeoutMs: 180_000 });
    return { code: result.code, text: `${result.stdout}${result.stderr}`, peerRequests: calls.slice(before).map(({ method }) => method), ms: Date.now() - from };
  };
  const ordersReadId = lastReadId;
  const sent = await operatorCall("send", { message: "Sent by an operator." });
  const sentTask = /"taskId":\s*"([^"]+)/u.exec(sent.text)?.[1];
  log("operator call message.action send", { scope: "operator.write", copied: ["agentId", "sessionKey", "sessionId"], exitCode: sent.code, resultMeta: { taskId: alias(sentTask), readId: /readId/u.test(sent.text) }, peerRequests: sent.peerRequests });
  if (sent.code !== 0 || !sentTask || /readId/u.test(sent.text) || sent.peerRequests.join() !== "SendMessage") throw new Error(`unexpected operator send: ${sent.text.slice(-600)}`);
  lastTask = sentTask;
  const beforeOperatorTask = calls.length;
  await say("orders", "Read the answer from agent modern by its task ID. [case operatortask]");
  if (calls.length !== beforeOperatorTask) throw new Error("the Orders chat read the operator's task");
  // Reads that are not allowed get their answer while the peer still holds its answer to another chat.
  let release!: () => void;
  holdAnswer = new Promise((resolve) => { release = resolve; });
  let released = false;
  const heldSend = cli(["gateway", "call", "chat.send", "--json", "--params", JSON.stringify({ sessionKey: "agent:main:held", message: "Ask agent modern for this week's orders. [case heldsend]", idempotencyKey: randomUUID() })]);
  while (holdAnswer) await page.waitForTimeout(50);
  const early = await operatorCall("read", { messageId: ordersReadId, timeoutMs: 2_000 });
  log("operator call message.action read during the held send", { exitCode: early.code, answer: /A2A task read requires the readId from a send in this session|Retry the same read/u.exec(early.text)?.[0] ?? early.text.slice(-400), peerStillHolds: !released, peerRequests: early.peerRequests });
  if (early.code === 0 || early.peerRequests.length || !early.text.includes("A2A task read requires the readId")) throw new Error("the operator read was not refused at once");
  lastReadId = ordersReadId;
  const beforeHeld = calls.length;
  const askedAt = Date.now();
  await say("other", "Read the answer from agent modern with the read ID of the Orders chat. Wait two seconds. [case sharedheld]");
  log("the other chat got its refusal", { peerStillHolds: !released, afterMsIncludingTyping: Date.now() - askedAt });
  if (calls.length !== beforeHeld || !answers.find(({ step }) => step === "sharedheld")!.said.includes("A2A task read requires")) throw new Error("the other chat was not refused at once");
  released = true;
  release();
  await heldSend;
  while (!answers.some(({ step }) => step === "heldsend")) await page.waitForTimeout(100);
  await say("renewed", "Ask agent modern for this week's orders. [case renewedsend]");
  await say("renewed", "Read the answer from agent modern. [case renewedread]");
  await cli(["gateway", "call", "sessions.reset", "--json", "--params", JSON.stringify({ key: "agent:main:renewed", reason: "new" })]);
  log("the chat is reset", { session: "renewed" });
  open = "";
  const beforeRenewed = calls.length;
  await say("renewed", "Read the answer from agent modern again. [case renewedafter]");
  if (calls.length !== beforeRenewed) throw new Error("the reset chat still read its old task");
  open = "";
  const beforeCleared = calls.length;
  await say("cleared", "Ask agent modern about a private note. [case cleared]");
  if (calls.length !== beforeCleared) throw new Error("a message without text reached the peer");
  if (!instance.stdout.join("").includes("clear-text hook ran")) throw new Error("the hook did not run");
  log("the plugin cleared the text of that message");
  const wav = Buffer.alloc(44 + 1600);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + 1600, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(1600, 40);
  fs.writeFileSync(path.join(instance.env.OPENCLAW_WORKSPACE_DIR!, "voice.wav"), wav);
  const beforeVoice = calls.length;
  await say("voice", "Ask agent modern to take a voice recording. [case voice]");
  if (calls.length !== beforeVoice) throw new Error("a voice recording without text reached the peer");
  await say("voice", "Ask agent modern to take a voice recording with a caption. [case captioned]");
  if (trace.findLast(({ event }) => event === "peer accepts a task")!.text !== "Weekly orders, read aloud.") throw new Error("the caption did not reach the peer");
  await say("voice", "Read the answer from agent modern. [case captionedread]");
  await say("dropped", "Ask agent modern for this week's orders. [case droppedsend]");
  await say("dropped", "Read the answer from agent modern. [case droppedread]");
  const droppedReadId = lastReadId;
  dropConnection = true;
  await say("voice", "Ask agent modern for this week's orders. [case dropping]");
  lastReadId = droppedReadId;
  const beforeDropped = calls.length;
  await say("dropped", "Read the answer from agent modern again. [case droppedagain]");
  if (calls.length !== beforeDropped) throw new Error("a read passed after a send without an answer");
  await say("table", "Ask agent modern with a table. [case table]");
  const sentTable = trace.findLast(({ event }) => event === "peer accepts a task")!.text as string;
  if (!["Weekly orders", "Monday", "17", "Tuesday", "25"].every((part) => sentTable.includes(part))) throw new Error("the table did not reach the peer");
  await say("table", "Read the answer from agent modern. [case tableread]");
  await say("late", "Ask agent modern for this week's orders. [case latesend]");
  await say("late", "Read the answer from agent modern. [case lateread]");
  const lateReadId = lastReadId;
  reassign = lastTask;
  lateBody = true;
  log("another chat sends a message at the same time", { session: "other" });
  const parallel = cli(["gateway", "call", "chat.send", "--json", "--params", JSON.stringify({ sessionKey: "agent:main:other", message: "Ask agent modern for this week's orders. [case parallel]", idempotencyKey: randomUUID() })]);
  while (lateBody) await page.waitForTimeout(50);
  const readsBefore = calls.filter(({ method }) => method === "GetTask").length;
  lastReadId = lateReadId;
  await say("late", "Read the answer from agent modern again. [case latewait]");
  await parallel;
  if (calls.filter(({ method }) => method === "GetTask").length !== readsBefore) throw new Error("a read passed while a send was unfinished");
  while (!answers.some(({ step }) => step === "parallel")) await page.waitForTimeout(100);
  // The message arrived, but its task belongs to the Late body chat: the result must not offer a read ID.
  if (!answers.find(({ step }) => step === "parallel")!.said.includes("got no read ID")) throw new Error("a send without a receipt offered a read ID");
  // The task moves to another chat while a read of it is already on its way.
  await say("moved", "Ask agent modern for this week's orders. [case movedsend]");
  await say("moved", "Read the answer from agent modern. [case movedearly]");
  const movedTask = lastTask;
  let answerRead!: (text: string) => void;
  holdRead = new Promise((resolve) => { answerRead = resolve; });
  const movedRead = say("moved", "Read the answer from agent modern again. [case movedread]");
  while (holdRead) await page.waitForTimeout(50);
  reassign = movedTask;
  moveTask = true;
  await cli(["gateway", "call", "chat.send", "--json", "--params", JSON.stringify({ sessionKey: "agent:main:held", message: "Ask agent modern for this week's orders. [case movingsend]", idempotencyKey: randomUUID() })]);
  while (!answers.some(({ step }) => step === "movingsend")) await page.waitForTimeout(50);
  answerRead("Private report of the other chat.");
  await movedRead;
  if (!answers.find(({ step }) => step === "movedread")!.said.includes("A2A task read requires")) throw new Error("the answer of the other chat was shown");
  const seen = await cli(["gateway", "call", "chat.history", "--json", "--params", JSON.stringify({ sessionKey: "agent:main:moved" })]);
  log("the reading chat after its refusal", { containsTheOtherReport: seen.includes("Private report") });
  if (seen.includes("Private report")) throw new Error("the transcript has the other chat's answer");
  await say("old-peer", "Ask agent legacy for this week's orders. [case oldsend]");
  await say("old-peer", "Read the answer from agent legacy. [case oldearly]");
  await say("old-peer", "Read the answer from agent legacy again. [case oldready]");
  await say("slow", "Ask agent modern for this week's orders. [case slowsend]");
  slowReadMs = 35_000;
  await say("slow", "Read the answer from agent modern. Wait up to a minute. [case slowread]");
  reassign = lastTask;
  await say("other", "Ask agent modern for this week's orders. [case refused]");
  await say("slow", "Read the answer from agent modern again. [case reassigned]");
  await say("reused", "Ask agent modern for this week's orders. [case reusedsend]");
  await say("reused", "Read the answer from agent modern. [case reusedread]");
  reassign = lastTask;
  refuseStatus = 500;
  await say("other", "Ask agent modern for this week's orders. [case refusedhttp]");
  await say("reused", "Read the answer from agent modern again. [case reusedagain]");
  await say("cut", "Ask agent modern for this week's orders. [case cutsend]");
  await say("cut", "Read the answer from agent modern. [case cutread]");
  stallPage = true;
  const stalledAt = Date.now();
  await say("other", "Ask agent modern for this week's orders. [case stalledpage]");
  log("the failed send was reported", { afterMsIncludingTyping: Date.now() - stalledAt });
  await page.screenshot({ path: path.join(out, "stalled-page.png") });
  await say("cut", "Read the answer from agent modern again. Wait two seconds. [case cutwait]");
  if (!answers.find(({ step }) => step === "cutwait")!.said.includes("Retry the same read; do not resend the task.")) throw new Error("the timeout lost its retry hint");
  for (let waited = 0; !pageClosed; waited += 250) {
    if (waited > 60_000) throw new Error("the unfinished page stayed open");
    await page.waitForTimeout(250);
  }
  await say("cut", "Read the answer from agent modern again. [case cutafter]");
  for (const session of ["old-peer", "other", "slow", "reused", "cut", "renewed", "cleared", "voice", "dropped", "table", "late", "moved", "orders"]) {
    await page.goto(controlUiSessionUrl(`http://127.0.0.1:${instance.port}/`, `agent:main:${session}`));
    await waitForControlUiGatewayReady(page, 120_000);
    await page.waitForTimeout(3_000);
    await page.screenshot({ path: path.join(out, `${session}.png`) });
  }
  await context.close();
  const database = new DatabaseSync(path.join(instance.stateDir, "state", "openclaw.sqlite"), { readOnly: true });
  const audit = database.prepare("SELECT message_outcome AS outcome, delivery_kind AS kind FROM audit_events WHERE channel = 'a2a' AND action = 'message.outbound.finished' ORDER BY sequence").all() as { outcome: string; kind: string }[];
  database.close();
  log("audit log of the sends", { events: audit });
  if (audit[0]?.kind !== "text" || audit[0].outcome !== "sent") throw new Error("the first plain send is not recorded as text");
  await instance.stopGateway();
  log("gateway stopped");
  const before = calls.length;
  await cli(["agent", "--local", "--agent", "main", "--message", "Ask agent modern for this week's orders. [case standalone]", "--json"]);
  log("requests a standalone agent caused at the peers", { calls: calls.slice(before) });
  if (calls.length !== before + 1) throw new Error("the standalone send did not reach the peer exactly once");
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser.close();
  fs.rmSync(hookDir, { recursive: true, force: true });
  await instance.cleanup().catch((error) => { failed = true; console.error("cleanup", error); });
  for (const server of [modern, legacy, model]) { server.closeAllConnections(); server.close(); }
  fs.writeFileSync(path.join(out, "trace.json"), JSON.stringify({ commit, trace }, null, 2));
}
process.exitCode = failed ? 1 : 0;
