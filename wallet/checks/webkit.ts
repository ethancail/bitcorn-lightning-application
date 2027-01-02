// Safari's engine (WebKitGTK through Playwright). It cannot make a passkey and has no
// simulator, so this only shows whether the window opens and the two pages can talk, both
// ways round. It cannot rename hosts either, so the node page is at 127.0.0.1.
//   node checks/webkit.ts
import { webkit } from "playwright-core";
import { homedir } from "node:os";
import { chainAt, certificate, PORTS, serveNodePage } from "../local/serve.ts";
import { askTicket, treasury } from "../local/member.ts";
import { startWorker } from "../local/worker.ts";
import { PUBLIC_RPC } from "../local/fork.ts";

const NODE = `http://127.0.0.1:${PORTS.node}`;
const treasurer = treasury();
const worker = await startWorker({ chain: chainAt(PUBLIC_RPC) }, { bindings: { SUBSCRIPTION_PUBLIC_KEY: treasurer.publicKey }, https: { ...certificate(), port: PORTS.wallet } });
const stopNode = await serveNodePage(`https://localhost:${PORTS.wallet}`, PUBLIC_RPC, (wallet) => askTicket(worker.mf.dispatchFetch.bind(worker.mf), wallet, treasurer.token()));
const browser = await webkit.launch({ executablePath: `${homedir()}/.cache/ms-playwright/webkit-2368/pw_run.sh` });
let failed = 0;
const show = (name: string, ok: boolean, detail: unknown = "") => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}  [${detail}]`); };
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  context.setDefaultTimeout(10_000);
  const page = await context.newPage();
  await page.goto(NODE);
  await page.locator("body[data-ready='1']").waitFor();
  console.log(`webkit ${browser.version()}`);
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.click("#link")]);
  await popup.locator("#backup-words").waitFor();
  show("a window: opens, knows who asked, and shows the first screen", (await popup.locator("#asker").innerText()).endsWith(NODE), await popup.locator("h1").innerText());
  await Promise.all([popup.waitForEvent("close"), popup.click("#cancel")]);
  await page.locator("#log", { hasText: "CANCELLED" }).waitFor();
  show("the answer comes back to the page", true, "cancelled");

  await page.addInitScript(() => { window.open = () => null; });
  await page.reload();
  await page.locator("body[data-ready='1']").waitFor();
  await page.click("#link");
  await page.locator("#backup-words").waitFor();
  show("the same tab: knows who asked", (await page.locator("#asker").innerText()).endsWith(NODE));
  await page.click("#backup-words");
  const words = await page.locator("#words li").allInnerTexts();
  await page.click("#words-done");
  await page.fill("#recovery-words", words.join(" "));
  await page.click("#check");
  await page.click("#make-passkey");
  const said = await page.locator(".problem:not(:empty)").innerText({ timeout: 4000 }).catch(() => "no answer after 4 s");
  console.log(`     asking for a passkey, which this version can't make: ${said}`);
} catch (err) {
  show("ran to the end", false, String(err).slice(0, 400));
} finally {
  await browser.close();
  stopNode();
  await worker.stop();
}
process.exit(failed ? 1 : 0);
