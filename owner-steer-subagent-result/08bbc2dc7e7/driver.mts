// Runs one isolated Gateway with a scripted loopback model and a loopback Telegram Bot API, then records which run takes a second message.
// Usage: node --import ./scripts/tsx.mjs .artifacts/proof-steer/driver.mts <outDir> <group|web>
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.ts";
import { writeOpenAiResponsesSse, writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.ts";
import { waitForControlUiGatewayReady } from "../../ui/src/test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../../ui/src/test-helpers/control-ui-e2e-session-urls.ts";

const out = path.resolve(process.argv[2]!);
const scenario = process.argv[3] as "group" | "web";
// "web" also runs without a correction ("none") and with one from Telegram ("telegram").
const from = process.env.PROOF_FROM ?? "web";
fs.mkdirSync(out, { recursive: true });
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const started = Date.now();
const trace: Record<string, unknown>[] = [];
const log = (event: string, fields: Record<string, unknown> = {}) => {
  trace.push({ t: Date.now() - started, event, ...fields });
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${event} ${JSON.stringify(fields)}`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what: string, check: () => unknown, ms = 90_000) => {
  for (const end = Date.now() + ms; !check(); await sleep(50)) if (Date.now() > end) throw new Error(`timeout: ${what}`);
};
const listen = async (server: http.Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
};
const bodyOf = async (request: http.IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
};

// Telegram Bot API stand-in: hands out queued updates and stores what the bot sends.
const bot = { id: 7000001, is_bot: true, first_name: "Helper", username: "synthetic_helper_bot", can_join_groups: true, can_read_all_group_messages: true };
const person = { id: 5000001, is_bot: false, first_name: "Sam", username: "synthetic_sam" };
const group = { id: -1001234567890, type: "supergroup", title: "Synthetic team" };
const direct = { id: person.id, type: "private", first_name: person.first_name };
const updates: Record<string, unknown>[] = [];
const sent: { method: string; id: number; text: string }[] = [];
let updateId = 100;
let messageId = 10;
const telegram = http.createServer(async (request, response) => {
  const method = request.url!.split("?")[0]!.split("/").at(-1)!;
  const raw = await bodyOf(request);
  let params: Record<string, any> = {};
  try { params = raw ? JSON.parse(raw) : {}; } catch { params = Object.fromEntries(new URLSearchParams(raw)); }
  const ok = (result: unknown) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ ok: true, result })); };
  if (method === "getMe") return ok(bot);
  if (method === "getUpdates") {
    const offset = Number(params.offset ?? 0);
    for (let waited = 0; waited < 2_000 && !updates.some((update) => (update.update_id as number) >= offset); waited += 50) await sleep(50);
    return ok(updates.filter((update) => (update.update_id as number) >= offset));
  }
  if (method === "getChat") return ok(String(params.chat_id) === String(group.id) ? group : direct);
  if (method === "getChatMember") return ok({ status: "administrator", user: bot });
  if (method === "getWebhookInfo") return ok({ url: "", has_custom_certificate: false, pending_update_count: 0 });
  if (/^(send|edit)Message/u.test(method)) {
    const id = method.startsWith("edit") ? Number(params.message_id) : ++messageId;
    log("bot sends to Telegram", { method, text: String(params.text ?? "").slice(0, 80) });
    sent.push({ method, id, text: String(params.text ?? params.rich_message?.text ?? JSON.stringify(params.rich_message ?? "")) });
    return ok({ message_id: id, from: bot, date: Math.floor(Date.now() / 1000), chat: String(params.chat_id) === String(group.id) ? group : direct, text: params.text ?? "" });
  }
  if (!/^(setMy|deleteMy|deleteWebhook|sendChatAction|getMy|setMessageReaction|answer|logOut|close)/u.test(method)) log("other Telegram call", { method, body: raw.slice(0, 300) });
  return ok(true);
});
const say = (chat: typeof group | typeof direct, text: string, extra: object = {}) => {
  const mention = text.indexOf(`@${bot.username}`);
  log("person writes in Telegram", { chat: chat.type, text: text.replace(`@${bot.username}`, "@bot"), ...("reply_to_message" in extra ? { replyToBot: true } : {}) });
  updates.push({ update_id: ++updateId, message: { message_id: ++messageId, from: person, chat, date: Math.floor(Date.now() / 1000), text, ...(mention >= 0 ? { entities: [{ type: "mention", offset: mention, length: bot.username.length + 1 }] } : {}), ...extra } });
};

// The model works in short steps until it reads the correction or its 15 seconds are over.
const CORRECTION = "use the corrected list";
type Item = { type?: string; role?: string; content?: unknown; output?: unknown; name?: string };
const textOf = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value ?? ""));
let working = 0;
let workRequests = 0;
let sequence = 0;
const answers: string[] = [];
const call = (response: http.ServerResponse, name: string, args: object) => {
  const item = { type: "function_call", id: `fc_${++sequence}`, call_id: `call_${sequence}`, name, arguments: JSON.stringify(args) };
  writeOpenAiResponsesSse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: `r_${sequence}`, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ]);
};
const model = http.createServer(async (request, response) => {
  if (request.method !== "POST") { request.resume(); response.writeHead(404).end(); return; }
  const input: Item[] = JSON.parse(await bodyOf(request)).input ?? [];
  const answer = (text: string) => {
    if (text.startsWith("Report") && !fs.existsSync(path.join(out, "request.json"))) fs.writeFileSync(path.join(out, "request.json"), JSON.stringify(input, null, 2));
    answers.push(text);
    log("model answers", { text });
    writeOpenAiResponsesText(response, { text, messageId: `m_${randomUUID()}`, responseId: `r_${randomUUID()}` });
  };
  const all = input.map((item) => textOf(item.content ?? item.output)).join("\n");
  const users = input.filter((item) => item.role === "user").map((item) => textOf(item.content));
  if (/concise session title|Generate a (short|concise)/iu.test(textOf(input[0]?.content))) { writeOpenAiResponsesText(response, { text: "Report", messageId: `m_${randomUUID()}`, responseId: `r_${randomUUID()}` }); return; }
  if (all.includes("Count the orders for the parent") && !all.includes("Ask a helper")) return answer("Helper result: 42 orders.");
  const corrected = users.some((text) => text.includes(CORRECTION));
  const report = scenario === "group" ? users.some((text) => text.includes("Make the report")) : all.includes("Helper result: 42 orders.");
  if (scenario === "web" && !report && users.some((text) => text.includes("Ask a helper"))) {
    if (!input.some((item) => item.type === "function_call_output")) return call(response, "sessions_spawn", { task: "Count the orders for the parent.", label: "orders" });
    return answer("The helper is counting. I will report back.");
  }
  if (!report) return answer("Hello.");
  if (!working) { working = Date.now(); log("the run starts its work"); }
  // OpenClaw keeps the final text of a helper-result turn private and asks for a message tool call instead.
  const handedOver = input.some((item) => item.type === "function_call" && item.name === "message");
  const sendReport = (text: string) => {
    if (scenario === "group" || answers.includes("Report from the old list.")) return answer(text);
    answers.push(text);
    log("model sends the report with the message tool", { text });
    call(response, "message", { action: "send", message: text });
  };
  if (handedOver && !(corrected && !answers.some((text) => text.includes("corrected list")))) return writeOpenAiResponsesText(response, { text: "NO_REPLY", messageId: `m_${randomUUID()}`, responseId: `r_${randomUUID()}` });
  if (corrected) return sendReport(answers.includes("Report from the old list.") ? "Second report, from the corrected list." : "Report from the corrected list.");
  if (Date.now() - working > 15_000) return sendReport("Report from the old list.");
  workRequests += 1;
  await sleep(700);
  call(response, "session_status", {});
});

const [telegramPort, modelPort] = [await listen(telegram), await listen(model)];
const instance = await createOpenClawTestInstance({
  name: `proof-steer-${scenario}`,
  entrypoint: ["dist/index.js"],
  startTimeoutMs: 600_000,
  env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, OPENCLAW_SKIP_CHANNELS: undefined, OPENCLAW_SKIP_PROVIDERS: undefined, VITEST: undefined },
  config: {
    update: { checkOnStart: false },
    gateway: { controlUi: { enabled: true } },
    cron: { enabled: false },
    session: { dmScope: "per-channel-peer" },
    messages: { groupChat: { unmentionedInbound: "room_event", visibleReplies: "automatic" }, queue: { mode: "steer" } },
    tools: { profile: "full", codeMode: false, toolSearch: false },
    commands: { ownerAllowFrom: [`telegram:${person.id}`] },
    agents: { ownership: "explicit", defaults: { workspace: "${OPENCLAW_WORKSPACE_DIR}", model: "fixture/scripted", modelPolicy: { allow: ["fixture/*"] } }, entries: { main: { identity: { name: "Helper" } } } },
    models: { catalogRefresh: { enabled: false }, providers: { fixture: { api: "openai-responses", apiKey: "synthetic-fixture-key", baseUrl: `http://127.0.0.1:${modelPort}/v1`, models: [{ id: "scripted", name: "Scripted model" }] } } },
    plugins: { allow: ["telegram"], entries: { telegram: { enabled: true } } },
    channels: { telegram: { enabled: true, botToken: "7000001:synthetic-token-for-loopback-tests-000", apiRoot: `http://127.0.0.1:${telegramPort}`, dmPolicy: "allowlist", allowFrom: [String(person.id)], groupPolicy: "open", groups: { "*": { requireMention: false } } } },
  },
});
instance.env.OPENCLAW_WORKSPACE_DIR = instance.state.path("public-workspace");
fs.mkdirSync(instance.env.OPENCLAW_WORKSPACE_DIR, { recursive: true });
const cli = async (args: string[]) => {
  const result = await instance.cli(args, { timeoutMs: 180_000 });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout;
};
const browser = await chromium.launch({ executablePath: process.env.PROOF_CHROME });
let failed = false;
try {
  await instance.startGateway();
  log("gateway ready", { commit, scenario });
  const context = await browser.newContext({ viewport: { width: 1180, height: 800 }, colorScheme: "light", recordVideo: { dir: path.join(out, "video"), size: { width: 1180, height: 800 } } });
  await context.addInitScript(() => localStorage.setItem("openclaw:control-ui:community-invite:v3", JSON.stringify({ dismissedAtMs: 1770000000000 })));
  context.setDefaultTimeout(120_000);
  const page = await context.newPage();
  await page.goto(JSON.parse(await cli(["dashboard", "--json"])).browserUrl);
  await waitForControlUiGatewayReady(page, 120_000);
  const chat = scenario === "group" ? group : direct;
  const sessionKey = scenario === "group" ? `agent:main:telegram:group:${group.id}` : `agent:main:telegram:direct:${person.id}`;
  const show = async () => {
    await page.goto(controlUiSessionUrl(`http://127.0.0.1:${instance.port}/`, sessionKey));
    await waitForControlUiGatewayReady(page, 120_000);
    await page.locator("openclaw-chat-pane.chat-pane-cache__pane--active").getByRole("textbox", { name: "Chat composer", exact: true }).waitFor();
  };
  say(chat, scenario === "group" ? `@${bot.username} hello` : "hello");
  await until("hello in Telegram", () => sent.some(({ text }) => text.includes("Hello.")));
  const hello = sent.findLast(({ text }) => text.includes("Hello."))!;
  await show();
  say(chat, scenario === "group" ? `@${bot.username} Make the report from the list.` : "Ask a helper to count the orders, then make the report.");
  await until("work", () => workRequests >= 3);
  if (scenario === "group") {
    say(chat, `Wait, ${CORRECTION}.`, { reply_to_message: { message_id: hello.id, from: bot, chat: group, date: Math.floor(Date.now() / 1000), text: "Hello." } });
  } else if (from === "telegram") {
    say(chat, `Wait, ${CORRECTION}.`);
  } else if (from === "web") {
    const composer = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active").getByRole("textbox", { name: "Chat composer", exact: true });
    await composer.fill(`Wait, ${CORRECTION}.`);
    await composer.press("Enter");
    log("owner writes in the Control UI", { text: `Wait, ${CORRECTION}.` });
  }
  const writtenAt = Date.now();
  await page.waitForTimeout(3_000);
  await page.screenshot({ path: path.join(out, "during.png") });
  await until("the report", () => answers.some((text) => text.includes(from === "none" ? "old list" : "corrected list")));
  if (from !== "none") log("the correction reached the model", { sameRun: !answers.includes("Report from the old list.") });
  await page.waitForTimeout(12_000);
  await page.screenshot({ path: path.join(out, "after.png") });
  log("everything the bot sent to Telegram", { sent });
  const finals = [...new Set(sent.map(({ text }) => text).filter((text) => text.includes("eport from the")))];
  const rejected = `${instance.stdout.join("")}${instance.stderr.join("")}`.split("\n").filter((line) => line.includes("steering rejected")).map((line) => ({ reason: /reason=(\S+)/u.exec(line)?.[1], channel: /channel=(\S+)/u.exec(line)?.[1], activeRun: /activeRunId=(announce:[a-z-]+)/u.exec(line)?.[1] }));
  log("result", { reportsInTelegram: finals, gatewayRefusals: rejected });
  await context.close();
  fs.writeFileSync(path.join(out, "gateway.log"), `${instance.stdout.join("")}${instance.stderr.join("")}`);
} catch (error) {
  failed = true;
  console.error(error);
  console.error(`${instance.stdout.join("")}${instance.stderr.join("")}`.split("\n").filter((line) => !line.includes("startup phase")).join("\n").slice(-4_000));
} finally {
  await browser.close();
  await instance.cleanup().catch((error) => { failed = true; console.error("cleanup", error); });
  for (const server of [telegram, model]) { server.closeAllConnections(); server.close(); }
  fs.writeFileSync(path.join(out, "trace.json"), JSON.stringify({ commit, scenario, trace }, null, 2));
}
process.exitCode = failed ? 1 : 0;
