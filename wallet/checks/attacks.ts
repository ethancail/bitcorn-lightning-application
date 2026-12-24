// The independent review's attacks (2026-12-22), replayed on the built window in a real Chromium, with simulated
// passkeys and a simulated chain and server, so each can go wrong in exactly the way it did for the reviewer.
// Each attack failed on f2f29cf, the code that was reviewed: reports/bitcorn-wallet-fixes.md.
//   node checks/attacks.ts [part of a name]
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { decodeFunctionData, encodeFunctionResult, getAddress, pad, slice, toHex, type Address, type Hex } from "viem";
import { getUserOperationHash } from "viem/account-abstraction";
import { buildWindow } from "../build.ts";
import { CHAIN_ID, ENTRY_POINT, factoryAbi, routerAbi, usdcAbi, WALLET_CODE, walletAbi } from "../src/config.ts";
import { encode, VERSION } from "../src/conversation.ts";
import { describe } from "../src/policy.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const WALLET = "https://wallet.test";
const NODE = "http://umbrel.local:3101";
const BOB: Address = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const EVE: Address = "0x000000000000000000000000000000000000dEaD";
let failed = 0;
const show = (name: string, ok: boolean, detail: unknown = "") => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}  [${String(detail).replaceAll("\n", " ")}]`); };

// ── A chain with nothing on it but these wallets: the contract's own rules for keys and nonces ──
interface OnChain { next: number; owners: Map<number, Hex>; nonce: number }
const chain = new Map<string, OnChain>();
const ran = new Map<string, { success: boolean; txHash: Hex }>();
let moved: { kind: string; amount: bigint; recipient: Address }[] = [];
let failNext = false;
/** What the server answers a send with, after the operation has already gone through. */
let sendSays: string | null = null;
const on = (a: string) => chain.get(a.toLowerCase());
const hashOf = (op: any): Hex => getUserOperationHash({ chainId: CHAIN_ID, entryPointAddress: ENTRY_POINT, entryPointVersion: "0.6", userOperation: {
  ...op, ...Object.fromEntries(["nonce", "callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas"].map((f) => [f, BigInt(op[f])])) } });
function apply(op: any): boolean {
  const self = op.sender.toLowerCase();
  let w = chain.get(self);
  if (Number(op.nonce) !== (w?.nonce ?? 0)) return false; // AA25: a used nonce
  if (op.initCode !== "0x") {
    // Making the contract is part of the check before the run, so it stays even when the run fails.
    w = { next: 1, owners: new Map([[0, decodeFunctionData({ abi: factoryAbi, data: slice(op.initCode as Hex, 20) }).args[0][0]]]), nonce: 0 };
    chain.set(self, w);
  }
  w!.nonce++;
  const txHash = toHex(ran.size + 1, { size: 32 });
  ran.set(hashOf(op), { success: !failNext, txHash });
  if (failNext) { failNext = false; return true; }
  for (const c of decodeFunctionData({ abi: walletAbi, data: op.callData }).args![0] as readonly { target: string; data: Hex }[]) {
    if (c.target.toLowerCase() !== self) continue;
    const d = decodeFunctionData({ abi: walletAbi, data: c.data });
    if (d.functionName === "addOwnerPublicKey") w!.owners.set(w!.next++, `${d.args[0]}${d.args[1].slice(2)}`);
    if (d.functionName === "removeOwnerAtIndex") {
      if (w!.owners.get(Number(d.args[0]))?.toLowerCase() !== d.args[1].toLowerCase()) throw new Error("WrongOwnerAtIndex");
      w!.owners.delete(Number(d.args[0]));
    }
  }
  const what = describe({ sender: op.sender, initCode: op.initCode, callData: op.callData });
  if (what.kind === "pay" || what.kind === "send") moved.push(what);
  return true;
}
const abi = [...walletAbi, ...usdcAbi, ...routerAbi] as const;
function rpc({ id, method, params }: any) {
  const answer = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  if (method === "eth_chainId") return answer(toHex(CHAIN_ID));
  if (method === "eth_getCode") return answer(on(params[0]) ? WALLET_CODE : "0x");
  const { to, data } = params[0];
  const d = decodeFunctionData({ abi, data }) as unknown as { functionName: string; args: any[] };
  const fee = d.functionName === "quoteFee" ? d.args[0] / 400n : 0n;
  const said: Record<string, () => unknown> = {
    nextOwnerIndex: () => BigInt(on(to)!.next), ownerAtIndex: () => on(to)!.owners.get(Number(d.args[0])) ?? "0x",
    balanceOf: () => 50_000_000n, paused: () => false, quoteFee: () => [fee, d.args[0] - fee], currentWindowVolume: () => 0n,
  };
  return answer(encodeFunctionResult({ abi, functionName: d.functionName, result: (said[d.functionName] ?? (() => 10n ** 15n))() } as any));
}
function serverSays(route: string, body: any): { status?: number; json: unknown } {
  if (route === "/rpc") return { json: rpc(body) };
  if (route === "/sponsor/prepare") {
    const op = { ...body, nonce: toHex(on(body.sender)?.nonce ?? 0), callGasLimit: "0x1", verificationGasLimit: "0x1", preVerificationGas: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", paymasterAndData: `0x${"99".repeat(20)}` };
    return { json: { ...op, op, block: "0x1", until: 0 } }; // the reviewed code took the operation bare
  }
  if (route === "/sponsor/send") {
    if (!apply(body)) return { status: 409, json: { error: "would_fail" } };
    return sendSays ? { status: 502, json: { error: sendSays } } : { json: { hash: hashOf(body) } };
  }
  const done = ran.get(body.hash);
  if (done) return { json: { state: "done", ...done } };
  return { json: { state: body.nonce !== undefined && (on(body.sender)?.nonce ?? 0) > Number(body.nonce) ? "never" : "waiting" } };
}

// ── The pages ──
await buildWindow();
const nodePage = (await build({ bundle: true, write: false, format: "iife", target: "es2022", logLevel: "error", stdin: { resolveDir: ROOT, loader: "ts", contents: `
  import { createWalletClient } from "./client/node-client.ts";
  const log = (t) => { sessionStorage.setItem("log", (sessionStorage.getItem("log") ?? "") + t + "\\n"); };
  const client = createWalletClient({ walletOrigin: "${WALLET}", back: "/stablecoin",
    onAnswer: (a) => log(a.type + " " + (a.code ?? "")), onSilence: (_, maybe) => log("silence " + maybe) });
  (window as any).ask = (what, way) => client.ask(what, way);
  client.resume();` } })).outputFiles[0].text;
const browser = await chromium.launch({ executablePath: `${homedir()}/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome`, args: ["--host-resolver-rules=MAP * ~NOTFOUND"] });
const TYPES: Record<string, string> = { html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml", woff2: "font/woff2" };
let evilAsk = "";
/** The node page: up, or taking forever to answer. */
let nodeAnswers = true;
/** While a page is on its way to another site the browser shows it to no test tool, so the wallet's page says here what is on it, and can be told to tap. */
let seenOnScreen = "";
let tapRetry = false;
async function visitor(): Promise<BrowserContext> {
  const c = await browser.newContext();
  c.setDefaultTimeout(6000);
  await c.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === "evil.example") return route.fulfill({ status: 302, headers: { location: `${WALLET}/#ask=${evilAsk}` } });
    // Any private page that shows what other people wrote.
    if (u.host === "umbrel.local:8080") return route.fulfill({ contentType: "text/html", body: `<h1>another app on the same box</h1><a id="link" href="https://evil.example/recipe">a link someone posted</a>` });
    if (u.origin === NODE) {
      if (!nodeAnswers) return; // never answered
      return u.pathname === "/page.js" ? route.fulfill({ contentType: TYPES.js, body: nodePage }) : route.fulfill({ contentType: TYPES.html, body: `<h1>node</h1><script src="/page.js"></script>` });
    }
    if (u.origin !== WALLET) return route.abort();
    if (u.pathname === "/seen") {
      seenOnScreen = route.request().postData() ?? "";
      const tap = tapRetry;
      tapRetry = false;
      return route.fulfill({ body: tap ? "tap" : "" });
    }
    if (route.request().method() === "POST") return route.fulfill(serverSays(u.pathname, route.request().postDataJSON()));
    const file = u.pathname === "/" ? "index.html" : u.pathname.slice(1);
    try { return await route.fulfill({ contentType: TYPES[file.split(".").at(-1)!], body: readFileSync(path.join(ROOT, "dist", file)) }); } catch { return route.fulfill({ status: 404, body: "" }); }
  });
  return c;
}
async function device(p: Page) {
  const cdp = await p.context().newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  const add = async (transport: "internal" | "usb") => (await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport, hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })).authenticatorId;
  return {
    first: await add("internal"), add,
    /** A simulated key otherwise answers every prompt by itself. */
    at: (authenticatorId: string, enabled: boolean) => cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled }),
    keys: async (authenticatorId: string) => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials,
    put: (authenticatorId: string, credential: any) => cdp.send("WebAuthn.addCredential", { authenticatorId, credential }),
  };
}
const title = (p: Page, text: string) => p.locator("h1", { hasText: text }).waitFor();
const problem = async (p: Page, text: string) => { const e = p.locator(".problem", { hasText: text }).first(); await e.waitFor(); return e.innerText(); };
const fromNode = async (p: Page, what: object) => { await p.goto(`${NODE}/stablecoin`); await p.evaluate((x) => (window as any).ask(x, "tab"), what); };
const nodeLog = (p: Page) => p.evaluate(() => sessionStorage.getItem("log") ?? "");
const newest = () => [...chain.keys()].at(-1)!;
const passkeysOn = (a: string) => [...on(a)!.owners.values()].filter((o) => o.length === 130);
async function makeWithWords(p: Page): Promise<string> {
  await fromNode(p, { type: "open" });
  await p.click("#create");
  await p.click("#backup-words");
  const words = await p.locator("#words li").allInnerTexts();
  await p.click("#words-done");
  for (const id of ["word-a", "word-b"]) await p.fill(`#${id}`, words[Number(/(\d+)/.exec(await p.locator(`label[for=${id}]`).innerText())![1]) - 1]);
  await p.click("#check");
  await p.click("#make-passkey");
  await title(p, "Your wallet is ready");
  await p.click("#ready");
  await p.waitForURL(`${NODE}/stablecoin`);
  return words.join(" ");
}
const PAY = (address: string, ref: Hex = toHex(7, { size: 32 })) => ({ type: "pay", address: getAddress(address), recipient: BOB, amount: "1000000", tradeRef: ref });

const attacks: Record<string, () => Promise<void>> = {
  "1 the 12 words turn off every passkey": async () => {
    const p = await (await visitor()).newPage();
    const d = await device(p);
    const words = await makeWithWords(p);
    const wallet = newest();
    const stolen = [(await d.keys(d.first))[0]];
    // Twice: "I lost my passkey" with a passkey that isn't lost. It adds one, and may not say one was turned off.
    let claims = "";
    await p.goto(WALLET);
    await p.click("#recover");
    await p.click("#recover-device");
    await title(p, "Create a new passkey");
    const usb = await d.add("usb");
    await d.at(d.first, false);
    await p.click("#make-passkey");
    await title(p, "Now approve it");
    await d.at(d.first, true);
    await d.at(usb, false);
    await p.click("#approve");
    await title(p, "You're back in");
    claims = await p.locator("main").innerText();
    stolen.push((await d.keys(usb))[0]);
    show("adding a passkey turns none off, and doesn't say it did", passkeysOn(wallet).length === 2 && !/doesn't open|don't open/.test(claims), claims);
    // A thief may also have put on a key of another kind, with software of their own.
    on(wallet)!.owners.set(on(wallet)!.next++, pad(EVE));
    const q = await (await visitor()).newPage();
    await device(q);
    await q.goto(WALLET);
    await q.click("#recover");
    await q.click("#recover-words");
    await q.fill("#recovery-words", words);
    await q.click("#words-open");
    await q.click("#make-passkey");
    await title(q, "You're back in");
    const said = await q.locator("main").innerText();
    show("after the 12 words: one new passkey, the words, and nothing else", on(wallet)!.owners.size === 2 && passkeysOn(wallet).length === 1, said);
    await q.click("#ready");
    await q.locator("#send-out").waitFor();
    const home = await q.locator("main").innerText();
    show("the member can see how many keys the wallet has", home.includes("1 passkey and your 12 words"), /What opens this wallet\n(.*)/.exec(home)?.[1]);
    for (const [i, credential] of stolen.entries()) {
      const t = await (await visitor()).newPage();
      const theirs = await device(t);
      await theirs.put(theirs.first, credential);
      await t.goto(WALLET);
      await t.click("#find");
      show(`old passkey ${i + 1} no longer opens it`, (await problem(t, "doesn't open this wallet").catch(() => t.locator("main").innerText())).includes("doesn't open this wallet"));
    }
  },
  "3 a second-device wallet is whole or unusable": async () => {
    const p = await (await visitor()).newPage();
    const d = await device(p);
    await fromNode(p, { type: "open" });
    await p.click("#create");
    await p.click("#backup-device");
    await p.click("#make-passkey");
    await title(p, "Now your second device");
    const usb = await d.add("usb");
    failNext = true;
    await p.click("#make-second");
    await p.locator("#retry").waitFor();
    const wallet = newest();
    const half = structuredClone(on(wallet)!);
    await d.at(usb, false);
    // Leaving now and coming back: told it was never finished, and a new one can be made from the same screen.
    const other = await p.context().newPage();
    const od = await device(other);
    await od.put(od.first, (await d.keys(d.first))[0]);
    await fromNode(other, { type: "open" });
    await other.click("#find");
    const unfinished = await other.locator(".problem:not(:empty)").first().innerText();
    show("left halfway: said to be unfinished, and can be started over", unfinished.includes("never finished") && await other.locator("#create").isEnabled(), unfinished);
    await p.click("#retry");
    const finished = await title(p, "Your wallet is ready").then(() => true, () => false);
    show("try again finishes it: both devices on, the starting key gone", finished && passkeysOn(wallet).length === 2 && on(wallet)!.owners.size === 2, `${on(wallet)!.owners.size} keys, ${passkeysOn(wallet).length} passkeys`);
    // The second device by itself.
    if (finished) {
      const s = await (await visitor()).newPage();
      const sd = await device(s);
      await sd.put(sd.first, (await d.keys(usb))[0]);
      await s.goto(WALLET);
      await s.click("#find");
      show("the second device alone opens it", await s.locator("#send-out").waitFor().then(() => true, () => false));
    }
    // What the reviewed code left behind: the starting key and one passkey. Two keys, and no way back in.
    chain.set(wallet, { ...half, owners: new Map([[0, half.owners.get(0)!], [1, passkeysOn(wallet)[0]]]), next: 2 });
    await fromNode(other, PAY(wallet));
    await other.click("#find");
    const refused = await problem(other, "no way back in").catch(async () => other.locator("h1").innerText());
    show("one device and a thrown-away key is refused for money", refused.includes("no way back in"), refused);
  },
  "5 a public site can't ask in a private page's name": async () => {
    const p = await (await visitor()).newPage();
    await device(p);
    await makeWithWords(p);
    evilAsk = encode({ v: VERSION, id: "e", back: "/", ...PAY(newest()), recipient: EVE, amount: "49000000" });
    await p.goto("http://umbrel.local:8080/");
    await p.click("#link");
    await p.waitForTimeout(1500);
    const seen = await p.locator("body").innerText();
    show("nothing it asked for is shown, and no page is named", !/Approve this payment|Asked by/.test(seen), seen.slice(0, 120));
    // The node's own page still can, in the same tab.
    await fromNode(p, PAY(newest()));
    await title(p, "Approve this payment");
    show("the node's own page still can, and is named", (await p.locator("#asker").innerText()).endsWith(NODE));
    await p.click("#cancel");
    await p.waitForURL(`${NODE}/stablecoin`);
    show("and gets its answer in the same tab", (await nodeLog(p)).trim().endsWith("cancelled"), await nodeLog(p));
    // The node page stops answering between the tap and the check.
    await p.goto(`${NODE}/stablecoin`);
    nodeAnswers = false;
    await p.addInitScript((wallet) => {
      if (location.origin === wallet) setInterval(async () => { if (await (await fetch("/seen", { method: "POST", body: document.body.innerText })).text()) document.querySelector<HTMLElement>("#retry")?.click(); }, 400);
    }, WALLET);
    await p.evaluate((x) => (window as any).ask(x, "tab"), PAY(newest()));
    let gone = "";
    for (let i = 0; i < 28 && !/hasn't answered|Approve this payment/.test(gone); i++) { await new Promise((r) => setTimeout(r, 500)); gone = seenOnScreen; }
    show("a node page that is gone: said so, nothing shown, and the wallet still opens", gone.includes("Nothing was sent.") && !gone.includes("Approve this payment"), gone);
    nodeAnswers = true;
    if (gone.includes("hasn't answered")) {
      tapRetry = true;
      show("it comes back: try again carries on", await title(p, "Approve this payment").then(() => true, () => false));
    }
  },
  "4 two tabs, one reference": async () => {
    const c = await visitor();
    const p = await c.newPage();
    const d = await device(p);
    await makeWithWords(p);
    const wallet = newest();
    const ref = `0x${"ab".repeat(32)}` as Hex;
    const second = await c.newPage();
    const sd = await device(second);
    await sd.put(sd.first, (await d.keys(d.first))[0]);
    moved = [];
    await fromNode(p, PAY(wallet, ref));
    await title(p, "Approve this payment");
    await fromNode(second, PAY(wallet, `0x${"AB".repeat(32)}`)); // the same one, in capitals
    await title(second, "Approve this payment");
    await p.click("#approve");
    await p.waitForURL(`${NODE}/stablecoin`);
    await second.click("#approve");
    const said = await second.locator(".problem:not(:empty)").first().innerText().catch(() => second.locator("body").innerText());
    show("the second tab says it already went, and pays nothing", moved.length === 1 && said.includes("already sent"), said);
    if (await second.locator("#retry").count()) { await second.click("#retry"); await second.click("#approve").catch(() => {}); await second.waitForTimeout(500); }
    await fromNode(p, PAY(wallet, ref));
    await p.waitForTimeout(1000);
    const kept = await p.evaluate(() => localStorage.getItem("bitcorn-wallet-sent"));
    show("the first tab's record is still there: one payment, however often it is asked for", moved.length === 1 && !!kept?.toLowerCase().includes(ref), `${moved.length} paid`);
  },
  "2 an unclear answer to a send": async () => {
    const p = await (await visitor()).newPage();
    await device(p);
    await makeWithWords(p);
    moved = [];
    for (const said of ["sponsor_refused", "send_unsure"]) {
      sendSays = said;
      await fromNode(p, PAY(newest(), toHex(sendSays.length, { size: 32 })));
      await p.click("#approve");
      await p.waitForTimeout(1500);
      const seen = `${await p.locator("body").innerText()} ${await nodeLog(p)}`;
      show(`the payment went, the answer was "${said}": never "nothing was sent"`, !seen.includes("Nothing was sent") && seen.trim().endsWith("sent"), seen);
    }
    sendSays = null;
    show("each went once", moved.length === 2, moved.length);
  },
};
for (const [name, attack] of Object.entries(attacks)) {
  if (process.argv[2] && !name.includes(process.argv[2])) continue;
  console.log(`\n${name}`);
  try { await attack(); } catch (err) {
    show("ran to the end", false, String(err).split("\n").slice(0, 3).join(" "));
    for (const c of browser.contexts()) for (const p of c.pages()) console.log("    ", p.url().slice(0, 60), "=>", (await p.locator("body").innerText().catch(() => "")).slice(0, 300).replaceAll("\n", " | "));
  }
  sendSays = null; nodeAnswers = true; failNext = false;
  for (const c of browser.contexts()) await c.close();
}
await browser.close();
console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
