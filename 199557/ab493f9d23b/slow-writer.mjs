// Loaded into the built Gateway with `node --import`. The build on disk is not changed. While the
// file PROOF_HOLD exists, the next write turn of the test chat waits, as it would on a busy disk.
import fs from "node:fs";
import { registerHooks } from "node:module";

const file = process.env.PROOF_HOLD;
const key = process.env.PROOF_KEY;
const before = "label:`runExclusiveSessionStoreWrite`,fn:t,";
let used = false;
globalThis.proofWriteTurn = async (identities, run) => {
  const mine = identities && [...identities].includes(key);
  if (mine && !used && fs.existsSync(file)) {
    used = true;
    fs.writeFileSync(`${file}.held`, "");
    while (fs.existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 5));
    used = false;
  }
  return await run();
};
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes("/dist/") || !loaded.source) return loaded;
    const source = loaded.source.toString();
    if (!source.includes(before)) return loaded;
    fs.writeFileSync(`${file}.hooked`, url.split("/").at(-1));
    return { ...loaded, source: source.replace(before, before.replace("fn:t,", "fn:()=>globalThis.proofWriteTurn(n.identities,t),")) };
  },
});
