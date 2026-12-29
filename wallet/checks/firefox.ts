// The main flow in Firefox, with the passkey simulator from its automation
// protocol (Marionette). Playwright cannot reach that simulator, so this talks
// to Firefox directly.
//   node checks/firefox.ts
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { storeName, USDC, usdcAbi } from "../src/config.ts";
import { PORTS, serveAll } from "../local/serve.ts";

const NODE = `http://umbrel.local:${PORTS.node}`;
const SELLER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const show = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : `  [${detail}]`}`);
};

const app = await serveAll();
const profile = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "ff-"));
const prefs: Record<string, unknown> = {
  "marionette.port": 8759, "network.dns.localDomains": "umbrel.local,wallet.test",
  "security.webauth.webauthn_enable_softtoken": true, "security.webauth.webauthn_enable_usbtoken": false,
  "dom.disable_open_during_load": true, "browser.shell.checkDefaultBrowser": false, "datareporting.policy.dataSubmissionEnabled": false,
  "app.update.disabledForTesting": true, "network.captive-portal-service.enabled": false, "network.connectivity-service.enabled": false,
};
writeFileSync(path.join(profile, "user.js"), Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n"));
const launch = () => spawn(`${homedir()}/.cache/ms-playwright/firefox-1553/firefox/firefox`, ["-headless", "-marionette", "-remote-allow-system-access", "-no-remote", "-profile", profile, "about:blank"], { stdio: "ignore" });
let firefox = launch();

let socket: net.Socket | undefined;
let buffer = Buffer.alloc(0);
let nextId = 1;
const waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
function onData(chunk: Buffer) {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const colon = buffer.indexOf(":");
    if (colon < 0) return;
    const end = colon + 1 + Number(buffer.subarray(0, colon));
    if (buffer.length < end) return;
    const m = JSON.parse(buffer.subarray(colon + 1, end).toString());
    buffer = buffer.subarray(end);
    if (!Array.isArray(m)) continue;
    const [, id, error, result] = m;
    const w = waiting.get(id);
    waiting.delete(id);
    if (error) w?.no(new Error(`${error.error}: ${error.message}`));
    else w?.ok(result);
  }
}
const send = (name: string, params: object = {}) => new Promise<any>((ok, no) => {
  const id = nextId++;
  waiting.set(id, { ok, no });
  const text = JSON.stringify([0, id, name, params]);
  socket!.write(`${Buffer.byteLength(text)}:${text}`);
});
const js = async (script: string, ...args: unknown[]) => (await send("WebDriver:ExecuteScript", { script, args })).value;
const click = async (css: string) => {
  await until(css, "const e = document.querySelector(arguments[0]); return e && !e.disabled", css);
  const { value } = await send("WebDriver:FindElement", { using: "css selector", value: css });
  await send("WebDriver:ElementClick", { id: Object.values(value as object)[0] });
};
async function until(what: string, script: string, ...args: unknown[]) {
  for (let i = 0; i < 100; i++) {
    const v = await js(script, ...args);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`${what} at ${await js("return document.URL + ' ' + document.readyState")}: ${await js("return document.body?.innerText")}`);
}
/** As a browser does it when it is told to: all that this page's site keeps here. */
const clearData = () => js("localStorage.clear(); indexedDB.deleteDatabase(arguments[0])", storeName("bitcorn-wallet"));
const heading = (t: string) => until(t, "return document.querySelector('h1')?.textContent.includes(arguments[0])", t);
const logged = (t: string) => until(t, "return document.querySelector('#log')?.textContent.includes(arguments[0])", t);
const go = (handle: string) => send("WebDriver:SwitchToWindow", { handle, focus: true });
/** Talk to a Firefox that has just been started. Its simulated passkeys begin anew. */
async function connect(): Promise<string> {
  for (let i = 0; ; i++) {
    try {
      await new Promise<void>((ok, no) => { const s = net.connect(8759, "127.0.0.1", () => { socket = s; s.on("data", onData); ok(); }); s.once("error", no); });
      break;
    } catch (err) {
      if (i > 80 || firefox.exitCode !== null) throw err;
      await sleep(250);
    }
  }
  const { capabilities } = await send("WebDriver:NewSession", { capabilities: { alwaysMatch: { acceptInsecureCerts: false } } });
  // Trust our own test certificate authority, in this throwaway profile only.
  await send("Marionette:SetContext", { value: "chrome" });
  await js(`Cc["@mozilla.org/security/x509certdb;1"].getService(Ci.nsIX509CertDB).addCertFromBase64(arguments[0], "CT,,");`,
    app.tls.ca.replace(/-----[A-Z ]+-----|\s/g, ""));
  await send("Marionette:SetContext", { value: "content" });
  await send("WebAuthn:AddVirtualAuthenticator", { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserConsenting: true, isUserVerified: true });
  return capabilities.browserVersion;
}

try {
  console.log(`\nfirefox ${await connect()}, node page ${NODE}`);
  await send("WebDriver:Navigate", { url: NODE });
  await until("page ready", "return document.body.dataset.ready");
  const facts = await js("return [isSecureContext, 'PublicKeyCredential' in window, typeof crypto.subtle, typeof crypto.getRandomValues].join(' ')");
  show("node page is a real plain-HTTP page: no passkeys, no crypto.subtle", facts === "false false undefined function", facts);
  const node = await send("WebDriver:GetWindowHandle");
  const nodeHandle = node.value ?? node;
  const wallet = async () => {
    for (let i = 0; i < 50; i++) {
      const handles: string[] = await send("WebDriver:GetWindowHandles");
      const other = handles.find((h) => h !== nodeHandle);
      if (other) return other;
      await sleep(200);
    }
    throw new Error("no wallet window opened");
  };
  await click("#link");
  const walletHandle = await wallet();
  await go(walletHandle);
  await click("#backup-words");
  await until("words", "return document.querySelector('#words')");
  const words: string[] = await js("return [...document.querySelectorAll('#words li')].map((x) => x.textContent)");
  await click("#words-done");
  await until("type", "return document.querySelector('#recovery-words')");
  await js("document.querySelector('#recovery-words').value = arguments[0]", words.join(" "));
  await click("#check");
  await click("#make-passkey");
  await heading("Last step: link your wallet");
  await click("#approve");
  await go(nodeHandle);
  await logged("LINKED");
  show("made with 12 words, on the network, and linked by the app's own check", true);

  const address = (await js("return document.querySelector('#wallet').textContent")).slice(0, 42);
  await app.fork.giveUsdc(address, 20_000_000n);
  const seller = () => app.fork.client.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [SELLER] });
  const before = await seller();
  await click("#pay");
  await go(walletHandle);
  await heading("Approve this payment");
  await click("#approve");
  await go(nodeHandle);
  await logged("SENT pay");
  show("paid, with no ETH in the wallet", (await seller()) - before === 1_496_250n && (await app.fork.client.getBalance({ address })) === 0n);

  await go(walletHandle);
  await clearData();
  await go(nodeHandle);
  await click("#pay");
  await go(walletHandle);
  await click("#find");
  await heading("Approve this payment");
  show("this browser forgot the wallet: found again from the passkey", true);

  // The money goes, and Firefox dies before it has put the wallet's last notes on the disk.
  await sleep(6000);
  const had = await seller();
  await click("#approve");
  for (let i = 0; i < 400 && (await seller()) === had; i++) await sleep(25);
  const dead = new Promise((r) => firefox.once("exit", r));
  firefox.kill("SIGKILL");
  await dead;
  socket?.destroy();
  [buffer, firefox] = [Buffer.alloc(0), launch()];
  await connect();
  await send("WebDriver:Navigate", { url: `https://wallet.test:${PORTS.wallet}/` });
  const last = await until("something about it", "const m = document.querySelector('main'); return m.querySelector('button') && m.innerText");
  show("it dies right after a payment left: started again, the wallet knows that it went", (await seller()) - had === 1_496_250n && last.includes("You sent $1.50 to this address. It went through."), last.replaceAll("\n", " | "));

  await clearData();
  await send("WebDriver:Navigate", { url: "about:blank" });
  await send("WebDriver:Navigate", { url: `https://wallet.test:${PORTS.wallet}/` });
  await click("#recover");
  await click("#recover-words");
  await until("type", "return document.querySelector('#recovery-words')");
  await js("document.querySelector('#recovery-words').value = arguments[0]", words.join(" "));
  await click("#words-open");
  await click("#make-passkey");
  await click("#try-passkey");
  await heading("You're back in");
  await click("#ready");
  await until("balance", "return document.querySelector('#send-out')");
  show("the 12 words alone put a new passkey on, with no node", true);
} catch (err) {
  show("ran to the end", false, String(err).slice(0, 600));
} finally {
  socket?.destroy();
  const gone = new Promise((r) => firefox.once("exit", r));
  if (firefox.exitCode === null) { firefox.kill(); await gone; }
  rmSync(profile, { recursive: true, force: true });
  await app.stop();
}
console.log(failed ? `${failed} FAILED` : "all ok");
process.exit(failed ? 1 : 0);
