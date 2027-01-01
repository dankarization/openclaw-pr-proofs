// Starts a built Gateway and a scripted model. In each round a person's message takes the write turn
// of a chat and keeps it for a moment (see slow-writer.mjs). Two notes for the same chat wait for
// their turn. Another client resets the chat, and only then the write turn is given back.
// Every call goes over WebSocket.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { connectGatewayClient, disconnectGatewayClient } from "../../src/gateway/test-helpers.e2e.ts";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.ts";
import { pathToFileURL } from "node:url";
import { createOpenClawTestInstance } from "../../test/helpers/openclaw-test-instance.ts";

const [out, rounds = "5"] = process.argv.slice(2);
const holdFile = path.join(path.resolve(out), "hold");
fs.mkdirSync(out, { recursive: true });
for (const suffix of ["", ".held", ".hooked"]) fs.rmSync(`${holdFile}${suffix}`, { force: true });
const KEY = "agent:main:reset-proof";
const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const built = JSON.parse(fs.readFileSync("dist/build-info.json", "utf8"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const lines: string[] = [];
const started = Date.now();
const say = (line: string) => {
  lines.push(line);
  console.log(line);
};
let replies = 0;
const model = http.createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    replies += 1;
    writeOpenAiResponsesText(response, { text: "Noted.", messageId: `m_${replies}`, responseId: `r_${replies}` });
  });
});
await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
const instance = await createOpenClawTestInstance({
  name: "inject-reset",
  entrypoint: ["dist/index.js"],
  env: {
    NODE_OPTIONS: `--import ${pathToFileURL(path.resolve(import.meta.dirname, "slow-writer.mjs")).href}`,
    PROOF_HOLD: holdFile,
    PROOF_KEY: KEY,
  },
  startTimeoutMs: 180_000,
  config: {
    agents: { defaults: { model: "fixture/scripted", modelPolicy: { allow: ["fixture/*"] } } },
    models: {
      catalogRefresh: { enabled: false },
      providers: { fixture: { api: "openai-responses", apiKey: "synthetic-fixture-key", baseUrl: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`, models: [{ id: "scripted", name: "Scripted model" }] } },
    },
  },
});
const events = new Map<string, number>();
const markerIn = (value: unknown) => JSON.stringify(value)?.match(/NOTE-\d+-(?:plain|versioned|after)/gu) ?? [];
type Outcome = { marker: string; ok: boolean; code?: string; reason?: string; message?: string; sent: number; answered: number };
const outcomes: Outcome[] = [];
const resets: { round: number; sent: number; answered: number }[] = [];
try {
  await instance.startGateway();
  const connect = (onEvent?: (event: { event: string; payload?: unknown }) => void) =>
    connectGatewayClient({
      url: instance.url,
      token: instance.gatewayToken,
      scopes: ["operator.admin", "operator.read", "operator.write"],
      requestTimeoutMs: 120_000,
      timeoutMs: 60_000,
      onEvent,
    });
  const client = await connect((event) => {
    if (event.event === "chat") {
      for (const marker of new Set(markerIn(event.payload))) {
        events.set(marker, (events.get(marker) ?? 0) + 1);
      }
    }
  });
  const person = await connect();
  const now = () => Date.now() - started;
  try {
    await client.request("sessions.create", { key: KEY, agentId: "main" });
    const inject = async (marker: string, fence: Record<string, unknown>) => {
      const sent = now();
      try {
        await client.request("chat.inject", { sessionKey: KEY, message: marker, ...fence });
        outcomes.push({ marker, ok: true, sent, answered: now() });
      } catch (error) {
        const failure = error as Error & { code?: string; gatewayCode?: string; details?: { reason?: string } };
        outcomes.push({ marker, ok: false, code: failure.gatewayCode ?? failure.code, reason: failure.details?.reason, message: failure.message, sent, answered: now() });
      }
    };
    const info = async () => {
      const history = (await client.request("chat.history", { sessionKey: KEY, limit: 5 })) as {
        sessionInfo?: { sessionId?: string; lifecycleRevision?: string };
        sessionId?: string;
      };
      return {
        sessionId: history.sessionInfo?.sessionId ?? history.sessionId,
        expectedLifecycleRevision: history.sessionInfo?.lifecycleRevision ?? null,
      };
    };
    say(`write turn hook: ${fs.readFileSync(`${holdFile}.hooked`, "utf8")}`);
    const until = async (what: string, check: () => boolean) => {
      const end = Date.now() + 20_000;
      while (!check()) {
        if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
        await sleep(5);
      }
    };
    await person.request("chat.send", { sessionKey: KEY, message: "hello", idempotencyKey: `hello-0-${started}` });
    await sleep(3_000);
    for (let round = 1; round <= Number(rounds); round += 1) {
      const before = await info();
      const mine = (kind: string) => outcomes.find(({ marker }) => marker === `NOTE-${round}-${kind}`);
      fs.writeFileSync(holdFile, "");
      const sent = person.request("chat.send", { sessionKey: KEY, message: `hello ${round}`, idempotencyKey: `hello-${round}-${started}` }).then(() => "OK", (error: Error) => error.message);
      await until("the write turn", () => fs.existsSync(`${holdFile}.held`));
      const notes = [inject(`NOTE-${round}-plain`, {}), inject(`NOTE-${round}-versioned`, before)];
      await sleep(1_000);
      const waiting = ["plain", "versioned"].filter((kind) => !mine(kind)).length;
      const resetSent = now();
      const reset = person.request("sessions.reset", { key: KEY, reason: "reset" }).then(() => resets.push({ round, sent: resetSent, answered: now() }));
      await sleep(1_000);
      const released = now();
      const answers = ["plain", "versioned"].map((kind) => mine(kind));
      fs.rmSync(holdFile);
      fs.rmSync(`${holdFile}.held`);
      await Promise.all([reset, ...notes]);
      const after = await info();
      await inject(`NOTE-${round}-after`, after);
      say(`round ${round}: ${waiting} of 2 notes wait for the write turn; then sessions.reset`);
      say(`  session id ${before.sessionId === after.sessionId ? "kept" : "changed"}, lifecycle revision ${before.expectedLifecycleRevision === after.expectedLifecycleRevision ? "kept" : "changed"}, reset answered ${resets.at(-1)!.answered - released} ms after the write turn was given back`);
      for (const [index, kind] of ["plain", "versioned", "after"].entries()) {
        const one = mine(kind)!;
        const when = kind === "after" ? "sent after the reset" : answers[index] ? `answered ${one.answered - resetSent} ms after the reset was sent, ${released - one.answered} ms before the write turn was given back` : "answered after the write turn was given back";
        say(`  ${kind}: ${one.ok ? "OK" : `${one.code ?? "error"} ${one.reason ?? "(no reason)"}: ${one.message?.replace(KEY, "<key>")}`} (${when})`);
      }
      say(`  the message that held the turn: ${(await sent).replace(KEY, "<key>")}`);
      await sleep(2_000);
    }
    await sleep(1_500);
  } finally {
    await Promise.all([client, person].map((each) => disconnectGatewayClient(each)));
  }
  await instance.stopGateway();

  const rows = new Map<string, number>();
  for (const [index, file] of fs.readdirSync(instance.stateDir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".sqlite")).entries()) {
    const copy = path.join(instance.stateDir, `proof-copy-${index}.db`);
    for (const suffix of ["", "-wal"]) {
      const source = path.join(instance.stateDir, `${file}${suffix}`);
      if (fs.existsSync(source)) fs.copyFileSync(source, `${copy}${suffix}`);
    }
    const db = new DatabaseSync(copy);
    try {
      if (!db.prepare("select 1 from sqlite_master where name='transcript_events'").get()) continue;
      for (const row of db.prepare("select * from transcript_events").iterate()) {
        for (const marker of new Set(markerIn(row))) rows.set(marker, (rows.get(marker) ?? 0) + 1);
      }
    } finally {
      db.close();
    }
  }
  say("");
  say("note | answer | rows in the transcript | chat events");
  for (const { marker, ok, code, reason } of outcomes) {
    say(`${marker} | ${ok ? "OK" : `${code ?? "error"} ${reason ?? "(no reason)"}`} | ${rows.get(marker) ?? 0} | ${events.get(marker) ?? 0}`);
  }
  say(`commit ${head}; build ${built.commit}; node ${process.version}; ${process.platform}`);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "trace.txt"), `${lines.join("\n")}\n`);
  fs.writeFileSync(path.join(out, "outcomes.json"), `${JSON.stringify({ outcomes, resets }, null, 1)}\n`);
} catch (error) {
  console.log("FAILED", error);
  fs.writeFileSync(path.join(out, "gateway.log"), instance.logs());
  throw error;
} finally {
  await instance.cleanup();
  model.close();
}
