// Runs one isolated Gateway, the built Control UI in Chrome and a scripted model, with
// `session.refineTitles: true`. A person writes in four Dashboard chats, and the script records the
// title after every reply, the saved session row and every title request.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.ts";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../../ui/src/test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../../ui/src/test-helpers/control-ui-e2e-session-urls.ts";

const [out, setting = "on"] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const built = JSON.parse(fs.readFileSync("dist/build-info.json", "utf8")).commit;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
const trace: Record<string, unknown>[] = [];
const log = (event: string, fields: Record<string, unknown> = {}) => {
  trace.push({ t: Date.now() - started, event, ...fields });
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${event} ${JSON.stringify(fields)}`);
};
const until = async (what: string, check: () => unknown, timeout = 60_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
};

const CHATS = {
  trip: { first: "Water the garden", title: "Watering the garden", next: ["Now something else. How do I get from Tbilisi to Batumi?", "hi", "How long is the train ride?", "Can I take a bike on the train?", "Where is the station in Batumi?", "Do I need to book the train early?", "What can I see there in one day?"] },
  garden: { first: "Which tomatoes grow well on a balcony?", title: "Balcony tomatoes", next: ["How big should the pot be?", "How often do I water tomatoes?", "Do they need full sun?", "When do I plant the tomatoes?", "Which soil is best for the pots?", "Can I keep the tomatoes indoors?", "How do I keep aphids away?"] },
  renamed: { first: "How do I descale a kettle?", title: "Descaling a kettle", next: ["Another topic. Which train goes to Kutaisi?", "Is there a later train?", "How much is the train?", "Is there food on the train?", "Can I buy the train ticket online?", "Does the train stop in Gori?", "Which side has the better view?"] },
  prepared: { first: "How do I clean a coffee grinder at home?", title: "Cleaning a coffee grinder", next: ["Now the trip. When does the train to Gori leave?", "How long is the ride?", "Is there a return train in the evening?", "How much is the train ticket?", "Is the museum open on Monday?", "Where can I eat near the station?", "Do I need cash there?"] },
} as const;
let holdReview = false;
let releaseReview = () => {};
const titleRequests: Record<string, unknown>[] = [];
let replies = 0;
const model = http.createServer(async (request, response) => {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  const all = Buffer.concat(parts).toString("utf8");
  replies += 1;
  let text = `Answer ${replies}.`;
  const review = all.includes("Decide whether a chat title still fits");
  const chat = Object.values(CHATS).find(({ first }) => all.includes(first));
  if (review || all.includes("Generate a concise session title")) {
    text = review && chat !== CHATS.garden ? "Train trip in Georgia" : chat!.title;
    const input = JSON.parse(all).input;
    const source = JSON.stringify(input).match(/Current title:.*?(?="[,}\]])/u)?.[0].replaceAll("\\n", "\n").split("\n");
    titleRequests.push({ kind: review ? "review" : "first title", answer: text, ...(source ? { source } : {}) });
    log(review ? "title review request" : "first title request", { route: request.url, answer: text, messages: source ? source.length - 1 : 1 });
    if (review && holdReview) await new Promise<void>((resolve) => (releaseReview = resolve));
  }
  writeOpenAiResponsesText(response, { text, messageId: `m_${replies}`, responseId: `r_${replies}` });
});
await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));

const instance = await createOpenClawTestInstance({
  name: "proof-197334",
  entrypoint: ["dist/index.js"],
  startTimeoutMs: 600_000,
  env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
  config: {
    update: { checkOnStart: false },
    gateway: { controlUi: { enabled: true } },
    cron: { enabled: false },
    ...(setting === "on" ? { session: { refineTitles: true } } : {}),
    agents: { defaults: { model: "fixture/scripted", utilityModel: "fixture/small", modelPolicy: { allow: ["fixture/*"] } }, entries: { main: { identity: { name: "Helper" } } } },
    models: {
      catalogRefresh: { enabled: false },
      providers: { fixture: { api: "openai-responses", apiKey: "synthetic-fixture-key", baseUrl: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`, models: [{ id: "scripted", name: "Scripted model" }, { id: "small", name: "Scripted small model" }] } },
    },
    plugins: { allow: [] },
  },
});
const cli = async (args: string[]) => {
  const result = await instance.cli(args, { timeoutMs: 300_000 });
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout;
};
const results: Record<string, unknown>[] = [];
const browser = await chromium.launch({ executablePath: process.env.PROOF_CHROME });
try {
  await instance.startGateway();
  log("gateway ready", { commit, built, setting });
  const context = await browser.newContext({ viewport: { width: 1180, height: 760 }, colorScheme: "light", recordVideo: { dir: path.join(out, "video"), size: { width: 1180, height: 760 } } });
  context.setDefaultTimeout(120_000);
  await context.addInitScript(() => {
    localStorage.setItem("openclaw:control-ui:community-invite:v3", JSON.stringify({ dismissedAtMs: 1770000000000 }));
  });
  const pairing = await context.newPage();
  await sleep(15_000);
  const handoff = JSON.parse(await cli(["dashboard", "--json"]));
  await pairing.goto(handoff.browserUrl);
  await waitForControlUiGatewayReady(pairing, 300_000);
  await pairing.close();
  const baseUrl = `http://127.0.0.1:${instance.port}/`;
  const row = async (key: string) => {
    const { sessions } = JSON.parse(await cli(["gateway", "call", "sessions.list", "--json", "--params", JSON.stringify({ agentId: "main" })]));
    const { displayName, label } = sessions.find((session: { key: string }) => session.key === key) ?? {};
    return { displayName, label };
  };
  const videos: Record<string, string> = {};
  for (const [name, chat] of Object.entries(CHATS)) {
    if (process.env.PROOF_ONLY && process.env.PROOF_ONLY !== name) continue;
    let key = `agent:main:dashboard:${name}`;
    const prepared = name === "prepared";
    if (!prepared) await cli(["gateway", "call", "sessions.create", "--json", "--params", JSON.stringify({ key, agentId: "main" })]);
    const page = await context.newPage();
    videos[name] = await page.video()!.path();
    if (process.env.PROOF_DEBUG) page.on("websocket", (ws) => { ws.on("framesent", (f) => { const t = String(f.payload); if (t.includes("title.prepare") || t.includes("sessions.create")) log("sent", { frame: t.slice(0, 400) }); }); ws.on("framereceived", (f) => { const t = String(f.payload); if (t.includes('"title"')) log("got", { frame: t.slice(0, 400) }); }); });
    page.on("pageerror", (error) => log("page error", { message: String(error) }));
    await page.goto(prepared ? `${baseUrl}new?agent=main` : controlUiSessionUrl(baseUrl, key));
    await waitForControlUiGatewayReady(page, 240_000);
    if (prepared) {
      const known = titleRequests.length;
      const draft = page.locator(".new-session-page__message");
      await draft.fill(chat.first);
      await until("the title prepared for the draft", () => titleRequests.length > known);
      await sleep(1_500);
      log("the title is ready before the first message is sent", { requests: titleRequests.length - known });
      const before = replies;
      await draft.press("Enter");
      await until("reply", () => replies > before);
    }
    const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
    const composer = pane.getByRole("textbox", { name: "Chat composer", exact: true });
    await composer.waitFor();
    const seen: string[] = [];
    const heading = pane.locator(".chat-pane__session-title-text").first();
    const currentTitle = async () => (await heading.innerText()).trim();
    const shot = async (file: string) => {
      await page.screenshot({ path: path.join(out, `${name}-${file}.png`) });
    };
    const messages = [chat.first, ...chat.next];
    for (const [index, text] of messages.entries()) {
      const before = replies;
      const last = index === 6;
      if (name === "renamed" && last && setting === "on") holdReview = true;
      if (!prepared || index > 0) {
        await composer.fill(text);
        await composer.press("Enter");
        await until("reply", () => replies > before);
      }
      await until("end of the reply", async () => !(await pane.getByRole("button", { name: /^Stop/u }).count()));
      await sleep(1_500);
      if (name === "renamed" && last && setting === "on") {
        await until("the review request", () => titleRequests.filter(({ kind }) => kind === "review").length === 3);
        log("the person renames the chat while the review request runs");
        await heading.click();
        const input = pane.locator(".chat-pane__session-title-input");
        await input.fill("My kettle notes");
        await input.press("Enter");
        await sleep(1_000);
        await shot("1-renamed-while-the-request-runs");
        holdReview = false;
        releaseReview();
        log("the model answers the review request", { answer: "Train trip in Georgia" });
        await sleep(3_000);
      }
      const shown = await currentTitle();
      seen.push(shown);
      log("title on screen", { chat: name, followUps: index, title: shown });
      if (index === 5) await shot("0-after-five-follow-ups");
      if (index === 6) await shot("2-after-six-follow-ups");
    }
    if (prepared) {
      const { sessions } = JSON.parse(await cli(["gateway", "call", "sessions.list", "--json", "--params", JSON.stringify({ agentId: "main" })]));
      key = sessions.map((session: { key: string }) => session.key).find((candidate: string) => candidate.includes(":dashboard:") && !Object.keys(CHATS).some((known) => candidate.endsWith(`:${known}`)));
    }
    await page.reload();
    await composer.waitFor();
    await sleep(3_000);
    const result = { chat: name, titleAfterEachMessage: seen, titleAfterReload: await currentTitle(), saved: await row(key) };
    results.push(result);
    log("RESULT", result);
    await shot("3-after-reload");
    await page.close();
  }
  fs.writeFileSync(path.join(out, "videos.json"), JSON.stringify(videos));
  await context.close();
} finally {
  await browser.close();
  await instance.stopGateway().catch(() => undefined);
  log("title requests", { total: titleRequests.length });
  fs.writeFileSync(path.join(out, "trace.json"), `${JSON.stringify({ commit, built, setting, node: process.version, platform: process.platform, results, titleRequests, trace }, null, 1)}\n`);
  await instance.cleanup();
  model.close();
}
