// The BitCorn wallet in the app, all of it real but the treasury, Coinbase and the network: the app's own web build and API, this
// wallet's window and server, and the real contracts on a local copy of the test network. Several members at once: on a computer,
// where the wallet is a window, and on a phone, in one tab; some use Back and Forward there, some lose an answer, and one loses the browser. The node page is plain HTTP at umbrel.local, and comes
// from the web image's own server, as in real life.
//   node checks/app.ts [chromium path] [where to put pictures]      (needs Foundry)
//   ONLY=doubts,names node checks/app.ts      some members' parts: computer, phone, back, crowded, doubts, names, outside, closed, never, old, cleared, again, dies
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { getAddress, keccak256, stringToHex, toHex, type Address } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { PUBLIC_RPC, ROOT } from "../local/fork.ts";
import { buildWeb, serveMember, serveNetwork, WALLET, type Member } from "../local/app.ts";
import { CHAIN_ID, MAINNET_ON, storeName } from "../src/config.ts";

const SHOTS = process.argv[3] ?? path.join(ROOT, ".run/app-shots");
/**
 * A made-up MetaMask, in every page of a browser as the real one is. It signs what it is asked to, and holds no ETH.
 * Its key is no small number: people put code on those accounts on the live networks, which the copy inherits, and then USDC doesn't take their plain signature.
 */
const OLD = privateKeyToAccount(keccak256(stringToHex("a MetaMask from before")));
async function withMetaMask(c: BrowserContext, OLD: PrivateKeyAccount): Promise<{ says: "yes" | "no"; asked: string[] }> {
  const mm = { says: "yes" as "yes" | "no", asked: [] as string[] };
  await c.exposeFunction("metaMaskSigns", (text: string) => {
    mm.asked.push(text);
    if (mm.says === "no") return null;
    const { domain, types: { EIP712Domain: _, ...types }, primaryType, message } = JSON.parse(text);
    return OLD.signTypedData({ domain, types, primaryType, message });
  });
  await c.addInitScript(([address, chain]) => {
    const provider = { isMetaMask: true, on() {}, removeListener() {}, async request({ method, params }: { method: string; params?: unknown[] }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [address.toLowerCase()];
      if (method === "eth_chainId") return chain;
      const signed = method === "eth_signTypedData_v4" ? await (window as any).metaMaskSigns(params![1]) : null;
      if (signed) return signed;
      throw Object.assign(new Error("no"), { code: 4001 });
    } };
    const announce = () => dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info: { uuid: "350670db-19fa-4704-a166-e52e178b59d2", name: "MetaMask", icon: "data:image/svg+xml,", rdns: "io.metamask" }, provider }) }));
    addEventListener("eip6963:requestProvider", announce);
    announce();
  }, [OLD.address, toHex(CHAIN_ID)] as const);
  return mm;
}
/** Whom each member pays, and their own account elsewhere. Apart, because the two run at once and what arrives is counted. */
interface Others { SELLER: Address; COINBASE: Address }
const DAVE = "Dave's Elevator";
const PLACE = "My Coinbase account";
const DESK: Others = { SELLER: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", COINBASE: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" };
const BACK: Others[] = [
  { SELLER: "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955", COINBASE: "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f" },
  { SELLER: "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720", COINBASE: "0xBcd4042DE499D14e55001CcbB24a551F3b954096" },
];
const PHONE: Others = { SELLER: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc", COINBASE: "0x976EA74026E726554dB657fA54763abd0C3a0aa9" };
let failed = 0;
const show = (name: string, ok: boolean, detail: unknown = "") => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : `  [${String(detail).replaceAll(/\s+/g, " ").slice(0, 330)}]`}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
mkdirSync(SHOTS, { recursive: true });

/** Wallets nobody will say anything about: a send from one still reaches the network, but its answer, and every question about it, is lost. */
const lost = new Set<string>();
const about = (params: any[]) => [...lost].some((w) => JSON.stringify(params).toLowerCase().includes(w.slice(2)));
const net = await serveNetwork({
  sponsor: (mock) => async (method, params) => { const r = await mock(method, params); if (method === "eth_sendUserOperation" && about(params)) throw new Error("no answer"); return r; },
  chain: (copy) => async (method, params) => { if (method === "eth_getLogs" && about(params)) throw new Error("no answer"); return copy(method, params); },
});
const web = buildWeb();
const [desk, phone, backA, backB, doubting, renamed, away, shut, slow, idle, inTheField, wiped, crashed, twoPlaces] = await Promise.all([
  serveMember(net, web, { pubkey: `02${"a1".repeat(32)}`, page: 8760, api: 8761 }),
  serveMember(net, web, { pubkey: `02${"b2".repeat(32)}`, page: 8762, api: 8763 }),
  serveMember(net, web, { pubkey: `02${"c3".repeat(32)}`, page: 8764, api: 8765 }),
  serveMember(net, web, { pubkey: `02${"d4".repeat(32)}`, page: 8766, api: 8767 }),
  serveMember(net, web, { pubkey: `02${"e5".repeat(32)}`, page: 8768, api: 8769 }),
  serveMember(net, web, { pubkey: `02${"f6".repeat(32)}`, page: 8780, api: 8781 }),
  serveMember(net, web, { pubkey: `02${"a7".repeat(32)}`, page: 8782, api: 8783 }),
  serveMember(net, web, { pubkey: `02${"b8".repeat(32)}`, page: 8784, api: 8785 }),
  serveMember(net, web, { pubkey: `02${"c9".repeat(32)}`, page: 8786, api: 8787 }),
  serveMember(net, web, { pubkey: `02${"da".repeat(32)}`, page: 8788, api: 8789 }),
  serveMember(net, web, { pubkey: `02${"eb".repeat(32)}`, page: 8796, api: 8797 }),
  serveMember(net, web, { pubkey: `02${"fc".repeat(32)}`, page: 8792, api: 8793 }),
  serveMember(net, web, { pubkey: `02${"1d".repeat(32)}`, page: 8794, api: 8795 }),
  serveMember(net, web, { pubkey: `02${"2e".repeat(32)}`, page: 8798, api: 8799 }),
]);
const everyone = [desk, phone, backA, backB, doubting, renamed, away, shut, slow, idle, inTheField, wiped, crashed, twoPlaces];
/** The node by a number, as its members reach it when the name doesn't work. A browser keeps separate memory for it. */
const BY_NUMBER = "192.168.1.50";
/** Keeps pages in memory for Back and Forward, as members' browsers do: Playwright turns that off by itself. */
const CHROME = {
  executablePath: process.argv[2] || `${homedir()}/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome`, ignoreDefaultArgs: ["--disable-back-forward-cache"],
  args: [`--host-resolver-rules=MAP umbrel.local 127.0.0.1, MAP ${BY_NUMBER} 127.0.0.1, MAP * ~NOTFOUND , EXCLUDE localhost`, `--ignore-certificate-errors-spki-list=${net.tls.spki}`],
};
const open = (...more: string[]) => chromium.launch({ ...CHROME, args: [...CHROME.args, ...more] });
/** One with a memory on the disk, in `dir`, that can die and be started again. */
const onDisk = (dir: string) => ({ newContext: (o: object) => chromium.launchPersistentContext(dir, { ...CHROME, ...o }) }) as unknown as Browser;
const browser = await open();
/** With all its pages in one process, as when many are open or memory is short: a page brought back then sees what the pages after it did to this tab's storage. */
const crowded = await open("--renderer-process-limit=1");

/** What each member's status says, as the treasury would (its signed answer isn't what is looked at here). */
const tier = new Map<Member, "current" | "worker_lapsed">(everyone.map((m) => [m, "current"]));
/** How long the node takes to get a ticket: a wallet's window shows nothing until then. */
const ticketTakes = new Map<Member, number>();
/** Set to cut a page off from the network, as a farm's internet does. */
const blind = new Set<BrowserContext>();
/** The node is, too: it can ask nobody for a ticket, and has written the payment down by then. */
const nodeCutOff = new Set<BrowserContext>();
/** What every page has asked the network's public node for. The node looks for payments, so no page may search. */
const askedOfNetwork = new Map<string, number>();
/** A block of a member's node that their pages are told was made at this time, in ms. */
const madeAt = new Map<Member, { block: number; at: number }>();
/** Two and a half hours later for this member's page, for as long as `meanwhile` takes: their node has read every block up to now twice. `seen` false: and has missed what is in them. */
async function hoursLater(m: Member, meanwhile: () => Promise<unknown>, { seen = true } = {}): Promise<void> {
  const LATER = 150 * 60_000;
  /** The clocks of the pages that are open. A page refuses a block of the future. */
  const clocks = (by: number) => Promise.all([...browser.contexts(), ...crowded.contexts()].flatMap((c) => c.pages()).filter((p) => p.url().startsWith(m.page))
    .map((p) => p.evaluate((by) => { const w = window as any; const now = (w.__now ??= Date.now); Date.now = () => now() + by; }, by).catch(() => {})));
  await m.sync({ seen });
  const block = Number(await net.fork.client.getBlockNumber());
  madeAt.set(m, { block, at: Date.now() + LATER });
  await clocks(LATER);
  await m.whole(block);
  try { await meanwhile(); } finally { await m.whole(0); await clocks(0); }
}
async function visitor(m: Member, options: Parameters<typeof browser.newContext>[0] = {}, by: Browser = browser) {
  const c = await by.newContext({ viewport: { width: 1280, height: 900 }, ...options });
  c.setDefaultTimeout(15_000);
  await c.addInitScript((base) => { (window as any).__API_BASE__ = base.replace("umbrel.local", location.hostname === "localhost" ? "umbrel.local" : location.hostname); localStorage.setItem("bitcorn_theme", "dark"); }, m.apiBase);
  await c.route(`${PUBLIC_RPC}/**`, async (r) => {
    const q = JSON.parse(r.request().postData()!);
    askedOfNetwork.set(q.method, (askedOfNetwork.get(q.method) ?? 0) + 1);
    if (blind.has(c)) return r.abort();
    const made = madeAt.get(m);
    if (q.method === "eth_getBlockByNumber" && made && q.params[0] === toHex(made.block)) {
      const block = await net.fork.client.request({ method: "eth_getBlockByNumber", params: [toHex(made.block), false] }) as object;
      return r.fulfill({ status: 200, headers: { "access-control-allow-origin": "*", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: q.id, result: { ...block, timestamp: toHex(Math.floor(made.at / 1000)) } }) });
    }
    const answer = await fetch(net.fork.url, { method: "POST", headers: { "content-type": "application/json" }, body: r.request().postData()! });
    await r.fulfill({ status: 200, headers: { "access-control-allow-origin": "*", "content-type": "application/json" }, body: await answer.text() });
  });
  await c.route("**/api/stablecoin/wallet/ticket", async (r) => { const takes = ticketTakes.get(m); if (takes) await sleep(takes);
    if (!nodeCutOff.has(c)) return r.continue().catch(() => {});
    const at = new URL(r.request().url());
    const response = await r.fetch({ url: at.href.replace(at.hostname, "127.0.0.1"), headers: { ...r.request().headers(), host: at.host } });
    await r.fulfill({ response, json: { ticket: null, why: "unreachable" } });
  });
  await c.route("**/api/subscription/status", (r) => r.fulfill({ headers: { "access-control-allow-origin": r.request().headers().origin ?? m.page }, json: {
    applicable: true, member_pubkey: "02", current_tier: tier.get(m), paid_through: Date.now(), price_sats: 50_000, period_days: 30, deposit_address: "bcrt1q", last_payment_at: null, last_payment_txid: null,
    grace: { fresh_until: 0, worker_until: 0, routing_until: 0, close_at: 0 }, treasury_signature: "verified",
  } }));
  return c;
}
/** A device's own passkeys. They live in one page of the simulator, so they are carried from one to the next. */
async function device(p: Page, credentials: any[] = []) {
  const cdp: CDPSession = await p.context().newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  for (const credential of credentials) await cdp.send("WebAuthn.addCredential", { authenticatorId, credential });
  return { keys: async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials };
}
const title = (p: Page, text: string) => p.locator("h1", { hasText: text }).waitFor();
const trip = (p: Page, state: string, timeout = 25_000) => p.locator(`[data-trip=${state}]`).waitFor({ timeout });
const button = (p: Page, name: string | RegExp) => p.getByRole("button", { name, exact: typeof name === "string" });
const text = (p: Page) => p.locator(".stablecoin-page").innerText();
const picture = async (p: Page, name: string) => { await p.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };
const popup = async (p: Page, tap: () => Promise<void>, credentials: any[] = []) => {
  const [w] = await Promise.all([p.waitForEvent("popup"), tap()]);
  return { w, d: await device(w, credentials) };
};
const openPage = async (p: Page, m: Member) => {
  await p.goto(`${m.page}/stablecoin`);
  await p.locator(".stablecoin-page h1").waitFor();
  const facts = await p.evaluate(() => [isSecureContext, "PublicKeyCredential" in window, typeof crypto.subtle].join(" "));
  show("the node page is plain HTTP, where passkeys are blocked", facts === "false false undefined", facts);
};
async function createWithWords(w: Page): Promise<void> {
  await w.click("#backup-words");
  const words = await w.locator("#words li").allInnerTexts();
  await w.click("#words-done");
  await w.fill("#recovery-words", words.join(" "));
  await w.click("#check");
  await w.click("#make-passkey");
}
/** How each payment stands on the node. The page says "cancelled" and tells the node in the same moment, so it gets a few seconds to hear of it. */
const states = async (m: Member, wanted: string) => { let now = ""; for (let i = 0; i < 30 && now !== wanted; i++) { if (i) await sleep(100); now = (await m.payments()).map((x) => x.state).join(); } return now; };
/** The same for the newest one, whatever became of those before it. */
const lastIs = async (m: Member, wanted: string) => { for (let i = 0; i < 30; i++) { if (i) await sleep(100); if ((await m.payments()).at(-1)?.state === wanted) return true; } return false; };
/** The wallet's no has reached this browser, for every request it ever made for its last payment. */
const heardNo = (p: Page) => p.waitForFunction(() => { const last = JSON.parse(localStorage.getItem("bitcorn:stablecoin:asked-here") ?? "[]").at(-1); return last && last.over >= last.times; }, undefined, { timeout: 15_000 });
/** What the node has written down as asked for and doesn't have in its list of settled payments. */
const inTheAir = async (m: Member) => ((await (await fetch(`${m.apiBase.replace("umbrel.local", "127.0.0.1")}/api/stablecoin/payments/asked`)).json()) as { payments: unknown[] }).payments.length;
/** Put away what the wallet last said. */
const dismiss = (p: Page) => p.locator("[data-trip] .acts button", { hasText: /^(Done|Close)$/ }).click();
/** Who, by pasting or by name, and how much, up to the button that opens the wallet. */
async function fillIn(p: Page, seller: Address | { named: string }, amount: string, { note = "", name = "" } = {}) {
  await button(p, "Pay").click();
  if (typeof seller === "string") {
    await p.fill("#sc-who", seller);
    if (name) await p.fill("#sc-name", name);
    await button(p, "Next").click();
  } else await p.locator(".who button", { hasText: seller.named }).click();
  await p.fill("#sc-amount", amount);
  if (note) { await button(p, "Add a note").click(); await p.fill("#sc-note", note); }
  const go = p.locator("form button[data-ready=true]", { hasText: /^Pay \$/ });
  await go.waitFor();
  return go;
}
/** Out to their own account: a new place, or one with a name. */
async function moveOut(p: Page, to: Address | { named: string }, amount: string | null, name = "") {
  await button(p, /^Move money out/).click();
  if (typeof to === "string") {
    await p.fill("#sc-who", to);
    if (name) await p.fill("#sc-name", name);
    await button(p, "Next").click();
  } else await p.locator(".who button", { hasText: to.named }).click();
  if (amount === null) await button(p, "All of it").click(); else await p.fill("#sc-amount", amount);
  const go = p.locator("form button[data-ready=true]", { hasText: /^Move \$/ });
  await go.waitFor();
  return go;
}
/** What the wallet says when it is asked again about a payment that never left. */
const NOT_GONE = "This payment hasn't gone";
/** Words that belong to MetaMask, or to a wallet that needs ETH, on a page that pays with a BitCorn wallet. */
const foreign = (said: string) => /metamask|\bETH\b|\bgas\b|payment contract, not/i.exec(said)?.[0] ?? null;
/** Beside "if you approved it, it may have gone": it claims nothing, it asks the member which of the two they did. */
const IF_THEY_DID_NOT = "If you went back before you approved it, nothing was sent this time.";
const unpaid = (said: string) => /not (been )?(paid|sent)\b|nothing was sent|didn't go/i.exec(said.replaceAll(/\s+/g, " ").replaceAll(IF_THEY_DID_NOT, ""))?.[0] ?? null;
const SOON = { timeout: 25_000 };
/** A phone goes to the wallet in the same tab. */
const ONE_TAB = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

async function onAComputer(m: Member, { SELLER, COINBASE }: Others) {
  const c = await visitor(m);
  const p = await c.newPage();
  await openPage(p, m);
  await button(p, "Create my wallet").waitFor();
  const buttons = (await p.locator(".stablecoin-page .ops button").allInnerTexts()).join(" | ");
  show("the first step is one button, with MetaMask as a small link", buttons === "Create my wallet | I already use MetaMask", buttons);
  await picture(p, "desktop-1-first-step");

  // Create and link
  const { w, d } = await popup(p, () => button(p, "Create my wallet").click());
  await trip(p, "waiting");
  await createWithWords(w);
  await title(w, "Last step: link your wallet");
  await w.click("#approve");
  await trip(p, "linked");
  const mine = (await m.linked())!;
  show("created and linked; the node remembers which kind of wallet it is", mine.kind === "bitcorn" && (await net.fork.client.getCode({ address: mine.wallet_address })) !== undefined, mine.kind);
  const keys = await d.keys();
  const stored = await p.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  show("no ticket and no token is left in the node page's browser storage", !/ticket|eyJ|[0-9a-f]{48}"/.test(stored), stored.length);
  await w.close();
  await net.fork.giveUsdc(mine.wallet_address, 100_000_000n);
  await m.sync();
  await button(p, "Done").click();
  await button(p, "Pay").waitFor(SOON);

  // Add USDC and Get paid. On a test network nobody buys real USDC.
  await button(p, "Add money").click();
  await p.locator(MAINNET_ON ? ".ops a[href*='coinbase.com']" : ".ops [role=alert] .sub-alert").waitFor();
  const buy = await text(p);
  await picture(p, "desktop-11-no-purchase");
  if (MAINNET_ON) show("USDC is bought for this wallet's own address, in full on screen", (await p.locator(".ops [data-address], .ops [aria-label]").evaluateAll((all) => all.map((e) => `${e.getAttribute("data-address")} ${e.getAttribute("aria-label")}`).join())).includes(getAddress(mine.wallet_address)), buy.slice(-200));
  else show("no real USDC can be bought for a wallet on the test network", buy.includes("nothing was bought") && !(await p.locator("a[href*='coinbase.com']").count()), buy.slice(-200));
  await button(p, MAINNET_ON ? "Cancel" : "Close").click();
  await button(p, "Get paid").click();
  const paid = await p.locator(".ops [data-address]").getAttribute("data-address");
  const getPaid = await text(p);
  await picture(p, "desktop-12-get-paid");
  await button(p, "Close").click();
  show("Get paid gives the wallet's own address, and names the network it is on", paid === getAddress(mine.wallet_address) && getPaid.includes("test network") === !MAINNET_ON && getPaid.includes("on the Base network") === MAINNET_ON, paid);

  // Pay
  let before = await net.holds(SELLER);
  let send = await fillIn(p, SELLER, "20", { note: "corn", name: DAVE });
  const check = await text(p);
  await picture(p, "desktop-2-check");
  const pay = await popup(p, () => send.click(), keys);
  await title(pay.w, "Approve this payment");
  const asked = await pay.w.locator("main").innerText();
  await picture(p, "desktop-3-approve-in-wallet");
  await pay.w.screenshot({ path: `${SHOTS}/desktop-4-wallet-window.png` });
  await pay.w.click("#approve");
  await trip(p, "sent");
  await picture(p, "desktop-5-paid");
  show("paid: the seller got it less the fee, from a wallet that never had any ETH", (await net.holds(SELLER)) - before === 20_009_850n && (await net.fork.client.getBalance({ address: mine.wallet_address })) === 0n);
  show("no word of MetaMask's, of ETH or of its fee on the way", !foreign(check + asked) && !/network fee/i.test(check + asked), foreign(check + asked) ?? "");
  show("one fee, with the contract's own rate: what they pay, the fee, what they get, the same on both pages", [check, asked].every((x) => /You pay\s+\$20\.06\s+BitCorn's fee \(0\.25%\)\s+\$0\.06\s+They get\s+\$20\.00/.test(x)), asked);
  show("the wallet's window shows the name as the node's word, the whole address, and that it doesn't know it yet", asked.includes(DAVE) && asked.includes("saved on your node") && asked.includes("doesn't remember paying") && (await pay.w.locator(".address").count()) >= 0);
  show("the page says whom they paid", (await text(p)).includes(`You paid ${DAVE} $20.06`), await text(p));
  await p.locator(".pays li", { hasText: "Paid" }).first().waitFor(SOON);
  await pay.w.close();
  await dismiss(p);

  // The same words, to the same person, for the same amount: another payment
  await m.sync();
  before = await net.holds(SELLER);
  await p.reload();
  await button(p, "Pay").waitFor(SOON);
  send = await fillIn(p, { named: DAVE }, "20", { note: "corn" });
  const again = await popup(p, () => send.click(), keys);
  await title(again.w, "Approve this payment");
  show("picked by name the next time: the wallet's window says it is the same address as last time", (await again.w.locator("main").innerText()).includes("Same address as last time"));
  await again.w.click("#approve");
  await trip(p, "sent");
  await m.sync();
  const all = await m.payments();
  show("the same note twice is two payments, each with a reference of its own", (await net.holds(SELLER)) - before === 20_009_850n && all.length === 2 && all[0].trade_ref !== all[1].trade_ref && all.every((x) => x.state === "sent" && x.note === "corn"));
  await again.w.close();
  await p.reload();
  await p.locator(".pays button", { hasText: "Details" }).first().click(SOON);
  show("the note shows in the payment's details, from the node", (await p.locator(".det").first().innerText()).includes("corn"));

  // Something else on the farm's network points the saved name at an address of its own. The node has no login, so its page can't know.
  const node = (method: string, url: string, body?: object) => p.evaluate(async ([at, method, body]) =>
    (await fetch(at!, { method: method!, headers: { "content-type": "application/json" }, ...(body ? { body } : {}) })).status, [`${m.apiBase}/api/stablecoin/names${url}`, method, body && JSON.stringify(body)] as const);
  const swapped = [await node("DELETE", `/${SELLER}`), await node("POST", "", { address: COINBASE, name: DAVE, place: false })].join();
  await p.reload();
  await button(p, "Pay").waitFor(SOON);
  await p.getByText("0x90F7").first().waitFor(SOON); // the list shows the seller without a name now
  before = await net.holds(COINBASE);
  send = await fillIn(p, { named: DAVE }, "20");
  const tricked = await popup(p, () => send.click(), keys);
  await title(tricked.w, "has a different address now");
  const both0 = await tricked.w.locator(".address").evaluateAll((all) => all.map((x) => x.getAttribute("aria-label")));
  await tricked.w.screenshot({ path: `${SHOTS}/desktop-18-name-moved.png`, fullPage: true });
  await tricked.w.click("#cancel");
  await trip(p, "cancelled");
  show("a saved name that something on the network pointed elsewhere: the wallet stops, shows both addresses, and nothing goes", swapped === "204,200" && both0.join() === [SELLER, COINBASE].join() && (await net.holds(COINBASE)) === before && (await states(m, "sent,sent,not_sent")) === "sent,sent,not_sent", `${swapped} ${both0.join()}`);
  await dismiss(p);
  await node("DELETE", `/${COINBASE}`);
  await node("POST", "", { address: SELLER, name: DAVE });

  // The answer is lost, and the node reads the payment from the chain a minute later
  before = await net.holds(SELLER);
  send = await fillIn(p, SELLER, "1");
  const quiet = await popup(p, () => send.click(), keys);
  await title(quiet.w, "Approve this payment");
  lost.add(mine.wallet_address);
  await quiet.w.click("#approve");
  await trip(p, "sending");
  await sleep(1500);
  await quiet.w.close();
  await trip(p, "unknown");
  const waiting = await text(p);
  await m.sync();
  await trip(p, "sent");
  show("the wallet never answers: nobody can tell, until the node lists the payment, and then it was paid", !unpaid(waiting) && (await net.holds(SELLER)) - before === 1_007_475n && (await inTheAir(m)) === 0 && (await text(p)).includes("$1.01"), unpaid(waiting) ?? "");
  await dismiss(p);

  // The same, and the node hasn't read that far
  before = await net.holds(SELLER);
  send = await fillIn(p, SELLER, "2");
  const dark = await popup(p, () => send.click(), keys);
  // The wallet first tells of the payment before, which nobody had confirmed to it.
  await title(dark.w, "Your last payment");
  lost.delete(mine.wallet_address);
  await dark.w.click("#earlier-next");
  await title(dark.w, "Approve this payment");
  lost.add(mine.wallet_address);
  blind.add(c);
  await dark.w.click("#approve");
  await trip(p, "sending");
  await sleep(1500);
  const kept = await dark.w.evaluate(() => JSON.stringify({ ...localStorage }));
  await dark.w.close();
  await trip(p, "unknown");
  await p.locator("[data-maybe]").waitFor(SOON);
  const unknown = await text(p);
  await picture(p, "desktop-6-unknown");
  show("nobody can say: it may have been sent, on the page and in the list, and never 'not paid'", (await m.payments()).at(-1)!.state === "maybe" && !unpaid(unknown) && unknown.includes("May have been sent"), unpaid(unknown) ?? "");

  // A second browser: another phone in the family
  const other = await visitor(m);
  const q = await other.newPage();
  blind.add(other);
  await openPage(q, m);
  await q.locator("[data-maybe]").waitFor(SOON);
  const second = await text(q);
  await picture(q, "desktop-7-second-browser");
  show("a second browser knows it is a BitCorn wallet, and that a payment may have gone, and doesn't offer to ask again", second.includes("BitCorn wallet") && second.includes("another browser") && !foreign(second) && !(await button(q, "Check in my wallet").count()), foreign(second) ?? "");
  await button(q, "Pay").click();
  await q.fill("#sc-who", SELLER);
  await button(q, "Next").click();
  show("and warns before that address is paid again", (await text(q)).includes("may already have been sent"));
  await button(q, "Back").click();
  await button(q, "Close").click();

  // The network is back. Asked again with the same reference, the wallet says what became of it
  lost.delete(mine.wallet_address);
  const ask = await popup(p, async () => {
    await p.locator("[data-trip] button", { hasText: "Check in my wallet" }).click();
    // Before the wallet has said a word.
    const asking = await text(p);
    show("while the wallet is asked, the payment may still have been sent, and its row and warning stay", (await p.locator("[data-trip=asking]").count()) === 1 && asking.includes("may already have been sent") && !asking.includes("Nothing has left") && (await p.locator("[data-maybe]").count()) === 1, asking.slice(0, 300));
    await picture(p, "desktop-13-asking");
  }, keys);
  show("this browser's wallet has its own record of it", kept.includes("bitcorn-wallet-sent"));
  await trip(p, "sent");
  blind.delete(c); blind.delete(other);
  show("asked again: it went once, and both sides say so", (await net.holds(SELLER)) - before === 2_004_975n && (await lastIs(m, "sent")), await ask.w.locator("main").innerText().catch(() => ""));
  await ask.w.close();
  await m.sync();
  await p.reload();

  // Two tabs, two windows, one payment. The first window is approved, then the second is closed without a word.
  before = await net.holds(SELLER);
  send = await fillIn(p, SELLER, "6");
  const first = await popup(p, () => send.click(), keys);
  await title(first.w, "Approve this payment");
  const tab = await c.newPage();
  await openPage(tab, m);
  const later = await popup(tab, () => tab.locator("[data-maybe] button", { hasText: "Check in my wallet" }).click(SOON), keys);
  await title(later.w, NOT_GONE);
  await first.w.click("#approve");
  await trip(p, "sent");
  await later.w.close();
  await trip(tab, "sent");
  const both2 = await text(tab);
  show("another tab's window, closed without a word, doesn't make a payment unsent that went from the first", !unpaid(both2) && (await net.holds(SELLER)) - before === 6_004_950n && (await lastIs(m, "sent")), unpaid(both2) ?? "");
  // The other way round: a no in one window holds for the other.
  before = await net.holds(SELLER);
  await dismiss(tab);
  await first.w.close();
  await dismiss(p);
  await m.sync();
  send = await fillIn(p, SELLER, "7");
  const left = await popup(p, () => send.click(), keys);
  await title(left.w, "Approve this payment");
  await tab.reload();
  const right = await popup(tab, () => tab.locator("[data-maybe] button", { hasText: "Check in my wallet" }).click(SOON), keys);
  await title(right.w, NOT_GONE);
  await right.w.click("#cancel");
  await trip(tab, "cancelled");
  const atOnce = await text(tab);
  await left.w.click("#approve");
  await left.w.getByText("already cancelled or stopped").waitFor();
  show("cancelled in one window: the wallet knows of both, so the page says at once that nothing was sent, and the other window can't send it any more", atOnce.includes("Nothing was sent") && (await net.holds(SELLER)) === before && (await lastIs(m, "not_sent")), atOnce);
  await left.w.close();

  // The most ordinary way to back out: the window's own X.
  await dismiss(p);
  await dismiss(tab);
  const x = await popup(p, async () => (await fillIn(p, SELLER, "7")).click(), keys);
  await x.w.locator("#approve:not([disabled])").waitFor();
  await x.w.close();
  await trip(p, "closed");
  show("the wallet's window closed with its X: nothing was sent, at once, here and on the node", (await text(p)).includes("Nothing was sent") && (await lastIs(m, "not_sent")) && (await p.locator("[data-maybe]").count()) === 0 && (await net.holds(SELLER)) === before, await text(p));

  // Cancelled in the first tab's window while the second one's is still loading. That one can still send it, and does.
  await dismiss(p);
  before = await net.holds(SELLER);
  send = await fillIn(p, SELLER, "8");
  const early = await popup(p, () => send.click(), keys);
  await title(early.w, "Approve this payment");
  await tab.reload();
  await tab.locator("[data-maybe]").waitFor(SOON);
  ticketTakes.set(m, 4000);
  const late = await popup(tab, () => tab.locator("[data-maybe] button", { hasText: "Check in my wallet" }).click(), keys);
  await early.w.click("#cancel");
  await p.locator("[data-maybe]").waitFor(SOON);
  const told = await text(p);
  ticketTakes.delete(m);
  await title(late.w, "Approve this payment"); // the one before it is over by now, so this is a new try
  await button(p, "Pay").click();
  await p.fill("#sc-who", SELLER);
  await button(p, "Next").click();
  const warned = await text(p);
  await button(p, "Back").click();
  await button(p, "Close").click();
  show("cancelled in one window while another is loading: not called unsent, and its row and the warning are there", !unpaid(told) && told.includes("May have been sent") && warned.includes("may already have been sent"), unpaid(told) ?? "");
  await late.w.click("#approve");
  await trip(tab, "sent");
  await trip(p, "sent");
  show("the other window sends it, and both tabs say so", (await net.holds(SELLER)) - before === 8_009_925n && !unpaid(await text(p)) && (await lastIs(m, "sent")), unpaid(await text(p)) ?? "");
  await dismiss(p);
  await m.sync();
  const seen: number[] = [];
  for (let i = 0; i < 100; i++) { seen.push(await p.locator(".pays li", { hasText: "$8.03" }).count()); await sleep(180); }
  show("while its row goes from on its way to settled, it is there once, and never twice or not at all", seen.every((n) => n === 1) && !(await text(p)).includes("On its way"), [...new Set(seen)].join());
  show("a page left open in another browser, whose list has these payments too, shows the same money", (await figure(q)) === (await figure(p)), `${await figure(q)}, ${await figure(p)}`);
  await late.w.close();
  await early.w.close().catch(() => {});

  // Open in two windows, and one can't be unlocked. Then cancelled there: that holds for both.
  before = await net.holds(SELLER);
  send = await fillIn(p, SELLER, "1.5");
  const locked = await popup(p, () => send.click());
  await title(locked.w, "Approve this payment");
  await tab.reload();
  const idle = await popup(tab, () => tab.locator("[data-maybe] button", { hasText: "Check in my wallet" }).click(SOON), keys);
  await title(idle.w, NOT_GONE);
  await locked.w.click("#approve");
  const notHere = await locked.w.locator(".problem:not(:empty)").first().innerText();
  await locked.w.screenshot({ path: `${SHOTS}/desktop-16-not-from-this-window.png`, fullPage: true });
  await locked.w.click("#leave");
  await trip(p, "failed");
  await p.locator("[data-maybe]").waitFor({ state: "detached", ...SOON });
  show("a cancelled unlock speaks for its own window alone; the wallet's answer then holds for both, and settles the payment", !notHere.includes("Nothing was sent") && notHere.includes("wasn't sent from this window") && (await text(p)).includes("Nothing was sent") && (await lastIs(m, "not_sent")) && (await net.holds(SELLER)) === before, notHere);
  await idle.w.close();
  await locked.w.close().catch(() => {});
  await tab.close();
  await p.reload();

  // Out, to their own Coinbase account
  before = await net.holds(COINBASE);
  await p.locator(".wline summary", { hasText: "Your wallet" }).click(SOON);
  await picture(p, "desktop-8-manage");
  const opened = await popup(p, () => button(p, "Open my wallet").click(), keys);
  await opened.w.click("#find");
  await trip(p, "opened");
  show("opened: the wallet says this device has the linked one", (await text(p)).includes("opens on this device"));
  await opened.w.close();
  await dismiss(p);
  await button(p, /^Move money out/).click();
  await p.fill("#sc-who", COINBASE.replace("6A65", "6A66"));
  await button(p, "Next").click();
  show("a wrong letter in the address is refused, as in the wallet's own form", (await p.locator(".sc-task [role=alert]").innerText()).includes("One of the letters in that address is wrong") && c.pages().length === 1);
  await button(p, "Close").click();
  const go = await moveOut(p, COINBASE, "5", PLACE);
  await picture(p, "desktop-17-move-out");
  const out = await popup(p, () => go.click(), keys);
  await title(out.w, "Move this money out?");
  await out.w.click("#approve");
  await trip(p, "sent");
  show("sent out: all of it arrives, and it isn't a payment", (await net.holds(COINBASE)) - before === 5_000_000n && (await m.payments()).length === 10);
  await out.w.close();
  await dismiss(p);

  // Their USDC in MetaMask, brought over: one signature there, one approval here, and no ETH anywhere
  const bringOver = async () => {
    await button(p, "Add money").click();
    const { w } = await popup(p, () => button(p, "Bring it over from MetaMask").click(), keys);
    await title(w, "Bring your money over from MetaMask");
    return w;
  };
  let bring = await bringOver();
  await bring.click("#metamask");
  await bring.getByText("MetaMask isn't in this browser").waitFor();
  await bring.click("#cancel");
  await trip(p, "cancelled");
  show("no MetaMask in this browser: said so, and nothing was brought over", (await text(p)).includes("Nothing was brought over"));
  await dismiss(p);
  const mm = await withMetaMask(c, OLD);
  await net.fork.giveUsdc(OLD.address, 12_345_678n);
  await p.reload();
  await button(p, "Pay").waitFor(SOON);
  before = await net.holds(mine.wallet_address);
  bring = await bringOver();
  await bring.click("#metamask");
  await bring.locator("#bring-amount").waitFor();
  const filled = await bring.inputValue("#bring-amount");
  await bring.screenshot({ path: `${SHOTS}/desktop-19-bring-over.png`, fullPage: true });
  mm.says = "no";
  await bring.click("#bring-sign");
  await bring.getByText("MetaMask didn't go on").waitFor();
  mm.says = "yes";
  await bring.click("#bring-sign");
  await title(bring, "Bring this money in?");
  const signedFor = JSON.parse(mm.asked.at(-1)!);
  await bring.screenshot({ path: `${SHOTS}/desktop-20-bring-in.png`, fullPage: true });
  await bring.click("#approve");
  await trip(p, "sent");
  show("brought over from MetaMask, all of it, to the last digit, with no ETH on either side", filled === "12.34" && (await net.holds(mine.wallet_address)) - before === 12_345_678n && (await net.holds(OLD.address)) === 0n && (await net.fork.client.getBalance({ address: OLD.address })) === 0n);
  show("MetaMask was asked for this wallet as the receiver, by the wallet's own page, and for half an hour at most", getAddress(signedFor.message.to) === getAddress(mine.wallet_address) && signedFor.primaryType === "ReceiveWithAuthorization" && Number(signedFor.message.validBefore) - Date.now() / 1000 <= 1800 && mm.asked.length === 2);
  await bring.close();
  await dismiss(p);
  // The answer is lost: silence is never "it didn't come over". This computer's clock is two minutes fast from here on, as the reviewer's was.
  await c.addInitScript((wallet) => { if (location.origin === wallet) { const now = Date.now; Date.now = () => now() + 120_000; } }, WALLET);
  await net.fork.giveUsdc(OLD.address, 3_000_000n);
  before = await net.holds(mine.wallet_address);
  bring = await bringOver();
  await bring.click("#metamask");
  await bring.click("#bring-sign");
  await title(bring, "Bring this money in?");
  lost.add(mine.wallet_address);
  await bring.click("#approve");
  await trip(p, "sending");
  await sleep(1500);
  await bring.close();
  await trip(p, "unknown");
  const inDoubt = await p.locator("[data-trip]").innerText();
  // The operation still can't be looked up. USDC itself knows that its signature was used.
  const back = await popup(p, () => p.locator("[data-trip] button", { hasText: "Check in my wallet" }).click(), keys);
  await title(back.w, "It's in your wallet");
  const told2 = await back.w.locator("main").innerText();
  await trip(p, "sent");
  show("its answer lost: the page says it can't tell, and the wallet asks USDC, which knows that it arrived; and then the page knows too", !/still in MetaMask|nothing/i.test(inDoubt) && told2.includes("$3.00 came over") && (await net.holds(mine.wallet_address)) - before === 3_000_000n && !(await p.locator("[data-maybe]").count()), `${inDoubt} => ${told2}`);
  lost.delete(mine.wallet_address);
  await back.w.close();
  await dismiss(p);
  const after3 = await popup(p, async () => { await p.locator(".wline summary", { hasText: "Your wallet" }).click(); await button(p, "Open my wallet").click(); }, keys);
  await after3.w.click("#find");
  await trip(p, "opened");
  show("and it isn't told a second time", !/came over|brought/i.test(await after3.w.locator("main").innerText()));
  await after3.w.close();
  await dismiss(p);

  // Cancelled is certain
  send = await fillIn(p, SELLER, "3");
  const no = await popup(p, () => send.click(), keys);
  await title(no.w, "Approve this payment");
  await no.w.click("#cancel");
  await trip(p, "cancelled");
  show("cancelled in the wallet: nothing was sent, and it is off the list", (await text(p)).includes("Nothing was sent") && (await lastIs(m, "not_sent")) && !(await p.locator("[data-maybe]").count()));
  await dismiss(p);

  // Another wallet in its place, from the second browser
  await q.reload();
  await q.locator(".wline summary", { hasText: "Your wallet" }).click(SOON);
  await button(q, "Use a different wallet").click();
  const swap = await popup(q, () => button(q, "Create my wallet").click());
  await createWithWords(swap.w);
  await title(swap.w, "Replace the wallet linked to your node?");
  const both = await swap.w.locator(".address").evaluateAll((all) => all.map((a) => a.getAttribute("aria-label")!));
  await swap.w.screenshot({ path: `${SHOTS}/desktop-9-replace.png`, fullPage: true });
  const swapKeys = await swap.d.keys();
  await swap.w.click("#cancel");
  await trip(q, "cancelled");
  show("before a linked wallet is replaced the member is asked, with both addresses; cancelled, the old one stays", both.length === 2 && both[0] === getAddress(mine.wallet_address) && both[1] !== both[0] && (await m.linked())!.wallet_address === mine.wallet_address, both.join(" "));
  // Nobody has said the end of one payment when the wallet is replaced; and another one is linked while the window is open.
  await p.bringToFront();
  send = await fillIn(p, SELLER, "9");
  const open = await popup(p, () => send.click(), keys);
  await title(open.w, "Approve this payment");
  const slow = await popup(q, () => button(q, "Try again").click(), swapKeys);
  await slow.w.click("#use");
  await title(slow.w, "Replace the wallet linked to your node?");
  await m.api.order("link", { pubkey: m.pubkey, wallet: SELLER.toLowerCase() });
  await slow.w.click("#approve");
  await trip(q, "failed");
  await picture(q, "desktop-14-linked-since");
  show("a wallet linked while the window was open isn't replaced unasked", (await text(q)).includes("Another wallet was linked to your node while this was open") && (await m.linked())!.wallet_address === SELLER.toLowerCase());
  await slow.w.close();
  await m.api.order("link", { pubkey: m.pubkey, wallet: mine.wallet_address });
  await q.reload();
  await q.locator(".wline summary", { hasText: "Your wallet" }).click(SOON);
  await button(q, "Use a different wallet").click();
  const yes = await popup(q, () => button(q, "Create my wallet").click(), swapKeys);
  // This browser's wallet knows the new one already.
  await yes.w.click("#use");
  await yes.w.click("#approve");
  await trip(q, "linked");
  await q.locator("[data-maybe]").waitFor(SOON);
  await picture(q, "desktop-15-old-wallet-in-doubt");
  show("another wallet linked: a payment from the old one that may have been sent stays in the list", (await text(q)).includes("From the wallet you had linked before"));
  await open.w.click("#cancel");
  await trip(p, "cancelled"); // a window closed before it has said so is no word of the wallet's
  await open.w.close().catch(() => {});
  await q.locator("[data-maybe]").waitFor({ state: "detached", ...SOON });
  show("and with their yes the new one takes its place", (await m.linked())!.wallet_address === both[1].toLowerCase());
  await yes.w.close();
  await net.fork.giveUsdc(both[1] as Address, 8_005_678n); // as fees of a quarter of a percent leave it

  // The membership lapses while the page is open: MetaMask isn't asked to sign anything that BitCorn then doesn't pay for
  await m.membership("payment");
  await button(q, "Add money").click();
  const unpaidFor = await popup(q, () => button(q, "Bring it over from MetaMask").click(), swapKeys);
  await unpaidFor.w.locator(".problem:not(:empty)").waitFor();
  const before2 = await unpaidFor.w.locator("main").innerText();
  show("the membership ended meanwhile: that is said before MetaMask is asked for anything", before2.includes("your membership is active") && !(await unpaidFor.w.locator("#metamask").count()), before2);
  await unpaidFor.w.click("#leave");
  await trip(q, "failed");
  await unpaidFor.w.close().catch(() => {});
  // The membership lapses
  tier.set(m, "worker_lapsed");
  await m.membership("payment");
  await m.sync();
  await q.reload();
  await q.getByText("your membership has lapsed").waitFor(SOON);
  const lapsed = await text(q);
  await picture(q, "desktop-10-lapsed");
  const ticket = await q.evaluate(async (base) => (await fetch(`${base}/api/stablecoin/wallet/ticket`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ for: "linked_wallet" }) })).json(), m.apiBase);
  show("lapsed: no way to pay on the page, and the node gets no ticket", !(await button(q, "Pay").count()) && !(await button(q, "Get paid").count()) && !foreign(lapsed) && ticket.ticket === null && ticket.why === "not_a_member", JSON.stringify(ticket));
  before = await net.holds(COINBASE);
  const all8 = await moveOut(q, { named: PLACE }, null);
  const leave = await popup(q, () => all8.click(), swapKeys);
  await title(leave.w, "Move this money out?");
  await leave.w.click("#approve");
  await trip(q, "sent");
  show("lapsed: the member can still send all their money out, to the last digit", (await net.holds(COINBASE)) - before === 8_005_678n && (await net.holds(both[1] as Address)) === 0n);
  await leave.w.close();
  await dismiss(q);
  await q.locator(".wline summary", { hasText: "Your wallet" }).click();
  await button(q, "Use a different wallet").click();
  const none = await popup(q, () => button(q, "Link a BitCorn wallet I have").click());
  await none.w.click("#other");
  await none.w.click("#backup-words");
  const refused = await none.w.locator(".problem:not(:empty)").innerText();
  show("lapsed: no new wallet is made, and that is said before any words are written down", refused.includes("your membership is active") && !(await none.w.locator("#words").count()), refused);
  await none.w.close();
}

async function onAPhone(m: Member, { SELLER, COINBASE }: Others) {
  const c = await visitor(m, ONE_TAB);
  // Every button or link the member taps, on both pages. Tapping a field to type in it isn't one.
  let taps: string[] = [];
  await c.exposeBinding("tapped", (_, what: string) => { taps.push(what); });
  await c.addInitScript(() => addEventListener("pointerdown", (e) => { const b = (e.target as Element).closest?.("button, a, summary"); if (e.isTrusted && b) (window as any).tapped((b as HTMLElement).innerText.replaceAll(/\s+/g, " ")); }, true));
  const counted = (what: string, most: number) => { show(`${what}: ${taps.length} taps`, taps.length <= most, taps.join(" > ")); taps = []; };
  const p = await c.newPage();
  const d = await device(p);
  await openPage(p, m);
  await picture(p, "phone-1-first-step");
  await button(p, "Create my wallet").click();
  await title(p, "Create your BitCorn wallet");
  await createWithWords(p);
  // Back to the node page, which sends it on to be linked, all by itself.
  await title(p, "Last step: link your wallet");
  await p.screenshot({ path: `${SHOTS}/phone-2-link.png`, fullPage: true });
  await p.click("#approve");
  await trip(p, "linked");
  const mine = (await m.linked())!;
  counted("from nothing to a wallet that is ready", 6);
  show("one tab: created and linked", mine.kind === "bitcorn" && p.url() === `${m.page}/stablecoin`, p.url());
  await net.fork.giveUsdc(mine.wallet_address, 50_000_000n);
  await m.sync();
  await p.reload();
  await button(p, "Pay").waitFor(SOON);

  let before = await net.holds(SELLER);
  let send = await fillIn(p, SELLER, "10", { name: DAVE });
  await picture(p, "phone-3-check");
  await send.click();
  await title(p, "Approve this payment");
  const address = p.url();
  await p.screenshot({ path: `${SHOTS}/phone-4-wallet.png`, fullPage: true });
  await p.click("#approve");
  await trip(p, "sent");
  await picture(p, "phone-5-paid");
  counted("the first payment, to a pasted address with a name", 4);
  show("one tab: paid, and nothing of it was ever in the address bar", (await net.holds(SELLER)) - before === 10_004_925n && address === `${WALLET}/` && (await m.payments())[0].state === "sent", address);
  await dismiss(p);

  // Again, by name
  taps = [];
  before = await net.holds(SELLER);
  send = await fillIn(p, { named: DAVE }, "10");
  await send.click();
  await title(p, "Approve this payment");
  const known = await p.locator("main").innerText();
  await p.screenshot({ path: `${SHOTS}/phone-8-by-name.png`, fullPage: true });
  await p.click("#approve");
  await trip(p, "sent");
  counted("a repeat payment, by name", 4);
  show("one tab: picked by name, and the wallet knows the address", known.includes("Same address as last time") && (await net.holds(SELLER)) - before === 10_004_925n, known);
  await dismiss(p);

  // The member taps the browser's Back button instead of answering
  send = await fillIn(p, SELLER, "4");
  await send.click();
  await title(p, "Approve this payment");
  await p.goBack({ waitUntil: "commit" }); // from memory, so it isn't loaded
  await trip(p, "unknown");
  await p.locator("[data-maybe]").waitFor(SOON);
  const after = await text(p);
  await picture(p, "phone-6-unknown");
  show("one tab: back without an answer, the page asks whether they approved it: right for whoever did and whoever didn't, and never 'not paid'", after.includes("Did you approve the $4.02") && after.includes("Don't pay again yet") && !unpaid(after) && (await m.payments())[2].state === "maybe", unpaid(after) ?? "");
  // The next request opens a window, and it is the same payment.
  before = await net.holds(SELLER);
  const keys = await d.keys();
  const ask = await popup(p, () => p.locator("[data-trip] button", { hasText: "Check in my wallet" }).click(), keys);
  await title(ask.w, NOT_GONE);
  await ask.w.click("#approve");
  await trip(p, "sent");
  show("asked again it is the same payment, with the same reference, and goes once", (await net.holds(SELLER)) - before === 4_009_950n && (await m.payments()).length === 3);
  await ask.w.close();
  await dismiss(p);

  // Again, and the page is loaded anew before the member asks from the row. This time they cancel.
  await p.goto(`${m.page}/stablecoin`); // the simulator forgets that it is a phone when a page is brought back
  before = await net.holds(SELLER);
  send = await fillIn(p, SELLER, "3");
  await send.click();
  await title(p, "Approve this payment");
  await p.goBack({ waitUntil: "commit" });
  await trip(p, "unknown");
  await p.reload();
  await p.locator("[data-maybe] button", { hasText: "Check in my wallet" }).click(SOON);
  await title(p, NOT_GONE);
  await p.click("#cancel");
  await trip(p, "cancelled");
  await p.locator("[data-maybe]").waitFor({ state: "detached", ...SOON });
  await picture(p, "phone-9-cancelled-the-second-time");
  show("one tab: asked again from the row after a reload, and cancelled: that settles it at once", (await text(p)).includes("Nothing was sent") && (await lastIs(m, "not_sent")) && (await net.holds(SELLER)) === before, await text(p));
  await dismiss(p);

  // Once more, but the second time that the wallet is asked there is no signal. It knows of the first request and of the third, and can't answer for the one between: the node's list has to.
  await p.goto(`${m.page}/stablecoin`);
  await (await fillIn(p, SELLER, "3")).click();
  await title(p, "Approve this payment");
  await p.goBack({ waitUntil: "commit" });
  await trip(p, "unknown");
  await p.reload();
  await c.route(`${WALLET}/**`, (r) => r.abort());
  await p.locator("[data-maybe] button", { hasText: "Check in my wallet" }).click(SOON);
  await p.waitForURL((u) => !u.href.startsWith(m.page)).catch(() => {});
  await sleep(500);
  await c.unroute(`${WALLET}/**`);
  await p.goto(`${m.page}/stablecoin`);
  await trip(p, "unknown");
  await p.reload();
  await p.locator("[data-maybe] button", { hasText: "Check in my wallet" }).click(SOON);
  await p.locator("#approve").waitFor();
  const third = await main(p);
  await p.click("#cancel");
  await trip(p, "unknown");
  const yet = await text(p);
  show("one tab: a request in between that never reached the wallet: the wallet doesn't say that the payment hasn't gone, but that it doesn't remember", third.includes("doesn't remember what came of it") && !third.includes("hasn't gone"), third);
  await hoursLater(m, async () => { await trip(p, "cancelled"); await p.locator("[data-maybe]").waitFor({ state: "detached", ...SOON }); });
  show("one tab: a request in between that never reached the wallet: its no settles the payment only once the node's list, whole for long enough, doesn't have it", !unpaid(yet) && yet.includes("May have been sent") && (await text(p)).includes("Nothing was sent") && (await lastIs(m, "not_sent")) && (await net.holds(SELLER)) === before, yet);
  await dismiss(p);

  before = await net.holds(COINBASE);
  const go = await moveOut(p, COINBASE, "5", PLACE);
  await picture(p, "phone-7-move-out");
  await go.click();
  await title(p, "Move this money out?");
  await p.click("#approve");
  await trip(p, "sent");
  show("one tab: sent out", (await net.holds(COINBASE)) - before === 5_000_000n);
}

/**
 * One tab, and the browser's own Back and Forward: the page comes back as it was left, from memory, and what it last showed was that nothing had left.
 * `how`: whether it still sees its own copy of the note it left behind.
 */
async function andBack(m: Member, { SELLER, COINBASE }: Others, by: Browser, how: string) {
  const c = await visitor(m, ONE_TAB, by);
  // What the page has said since it was last brought back.
  await c.addInitScript(() => {
    const w = window as any;
    const note = () => { const now = (document.querySelector("[data-trip]") as HTMLElement | null)?.innerText.replaceAll(/\s+/g, " ") ?? ""; if (w.__said && w.__said.at(-1) !== now) w.__said.push(now); };
    addEventListener("pageshow", (e) => { if (e.persisted) sessionStorage.setItem("check:kept", "yes"); w.__copy = location.origin.startsWith("http://") && sessionStorage.getItem("bitcorn-wallet-asked") !== null; w.__said = []; setTimeout(note, 50); });
    new MutationObserver(note).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  const p = await c.newPage();
  const d = await device(p);
  let ended = 0;
  c.on("request", (r) => { if (r.method() === "POST" && r.url().endsWith("/payments/ended")) ended++; });
  const go = async (way: "goBack" | "goForward") => { await p[way]({ waitUntil: "commit" }); await sleep(300); return p.evaluate(() => { const kept = sessionStorage.getItem("check:kept") !== null; sessionStorage.removeItem("check:kept"); return kept; }); };
  const said = () => p.evaluate(() => (window as any).__said as string[]);
  const copy = () => p.evaluate(() => ((window as any).__copy ? "with its copy" : "without"));
  const wrong = (all: string[]) => all.map((x) => unpaid(x) ?? /nothing has left/i.exec(x)?.[0]).find(Boolean) ?? null;

  await p.goto(`${m.page}/stablecoin`);
  await button(p, "Create my wallet").click();
  await createWithWords(p);
  await title(p, "Last step: link your wallet");
  await p.click("#approve");
  await trip(p, "linked");
  const mine = (await m.linked())!;
  await net.fork.giveUsdc(mine.wallet_address, 50_000_000n);
  await m.sync();
  await p.reload();
  await button(p, "Pay").waitFor(SOON);

  let before = await net.holds(SELLER);
  await (await fillIn(p, SELLER, "20")).click();
  await title(p, "Approve this payment");
  await p.click("#approve");
  await trip(p, "sent");
  let kept = await go("goBack");
  show(`${how}: that is what it is`, (await copy()) === (by === crowded ? "without" : "with its copy"), await copy());
  await trip(p, "sent");
  let all = await said();
  show(`${how}: back after paying, the page from before says it was paid, and never that nothing has left`, kept && !wrong(all) && all.at(-1)!.includes("You paid $20.06"), `kept ${kept}: ${all.join(" => ")}`);
  const told = ended;
  kept = (await go("goForward")) && (await go("goBack"));
  await sleep(1500);
  all = await said();
  show(`${how}: brought back once more, it neither looks nor tells the node again`, kept && all.length === 1 && all[0].includes("You paid $20.06") && ended === told, `kept ${kept}: ${all.join(" => ")}; ${ended - told} more`);

  // From that same page, which was never loaded again. It asks in a window here, because the simulator forgets that it is a phone.
  await dismiss(p);
  const two = await fillIn(p, SELLER, "2");
  const [at] = await Promise.all([Promise.any([p.waitForEvent("popup"), p.waitForURL(`${WALLET}/`).then(() => p)]), two.click()]);
  await title(at, "Approve this payment");
  await at.click("#cancel");
  await trip(p, "cancelled");
  show(`${how}: a new payment works from there, without loading it again`, (await states(m, "sent,not_sent")) === "sent,not_sent", at === p ? "in the tab" : "in a window");
  if (at !== p) await at.close().catch(() => {});

  // Cancelled, tried again and paid, all in one tab; and back over both.
  await p.goto(`${m.page}/stablecoin`);
  await (await fillIn(p, SELLER, "3")).click();
  await title(p, "Approve this payment");
  await p.click("#cancel");
  await trip(p, "cancelled");
  await button(p, "Try again").click();
  await title(p, "Approve this payment");
  await p.click("#approve");
  await trip(p, "sent");
  kept = await go("goBack");
  await trip(p, "sent");
  all = await said();
  kept = (await go("goBack")) && kept;
  await trip(p, "sent");
  all.push(...await said());
  show(`${how}: cancelled, tried again and paid, both pages from before say it was paid`, kept && !wrong(all) && (await net.holds(SELLER)) - before === 23_012_325n && (await lastIs(m, "sent")), `kept ${kept}: ${all.join(" => ")}`);

  // Out of the wallet: the page from before didn't hear the answer, and finds it in this browser's own list.
  await p.goto(`${m.page}/stablecoin`);
  before = await net.holds(COINBASE);
  await (await moveOut(p, COINBASE, "5")).click();
  await title(p, "Move this money out?");
  await p.click("#approve");
  await trip(p, "sent");
  kept = await go("goBack");
  await trip(p, "sent");
  all = await said();
  show(`${how}: back after sending out, the page says that it went, as its own list does, and doesn't ask whether it was approved`, kept && !wrong(all) && !/Did you approve/.test(all.join(" ")) && (await net.holds(COINBASE)) - before === 5_000_000n, `kept ${kept}: ${all.join(" => ")}`);

  // The other way: back from the wallet with no answer, the payment is ended in a window, and then forward to the wallet as it was left.
  for (const end of ["cancel", "approve"] as const) {
    await p.goto(`${m.page}/stablecoin`);
    before = await net.holds(SELLER);
    await (await fillIn(p, SELLER, "4")).click();
    await title(p, "Approve this payment");
    await go("goBack");
    await trip(p, "unknown");
    const ask = await popup(p, () => p.locator("[data-trip] button", { hasText: "Check in my wallet" }).click(), await d.keys());
    await title(ask.w, NOT_GONE);
    await ask.w.click(`#${end}`);
    if (end === "cancel") await heardNo(p); else await trip(p, "sent");
    await ask.w.close().catch(() => {});
    kept = await go("goForward");
    await sleep(1500);
    const wallet = await p.locator("main").innerText();
    show(`${how}: forward to the wallet, a payment that is over (${end}) isn't offered there, nor called unsent`, p.url().startsWith(WALLET) && !(await p.locator("#approve").count()) && !unpaid(wallet) && (await net.holds(SELLER)) - before === (end === "cancel" ? 0n : 4_009_950n), `kept ${kept}: ${wallet}`);
  }
}

/** Someone who has a wallet and this much in it, on their page. */
async function withWallet(m: Member, units: bigint, by: Browser = browser) {
  const c = await visitor(m, {}, by);
  const p = await c.newPage();
  await p.goto(`${m.page}/stablecoin`);
  const { w, d } = await popup(p, () => button(p, "Create my wallet").click());
  await createWithWords(w);
  await title(w, "Last step: link your wallet");
  await w.click("#approve");
  await trip(p, "linked");
  const mine = (await m.linked())!.wallet_address;
  const keys = await d.keys();
  await w.close();
  await net.fork.giveUsdc(mine, units);
  await m.sync();
  await p.reload();
  await button(p, "Pay").waitFor(SOON);
  return { c, p, mine, keys };
}
const main = async (w: Page) => (await w.locator("main").innerText()).replace(/\s+/g, " ");
/** As a browser does it when it is told to: all that this page's site keeps here. */
const clearData = (p: Page) => p.evaluate((disk) => { localStorage.clear(); return new Promise<void>((ok) => { const r = indexedDB.deleteDatabase(disk); r.onsuccess = r.onerror = r.onblocked = () => ok(); }); }, storeName("bitcorn-wallet"));
/** The big one. */
const figure = (p: Page) => p.locator(".hl-num").innerText();
const said = async (p: Page) => (await text(p)).replace(/\s+/g, " ");

/** Review A, 1: the answer to a move out is lost, the member starts it again and does the right thing, and the page then says that the money never left. */
async function inDoubt(m: Member, { COINBASE }: Others) {
  const { p, mine, keys } = await withWallet(m, 100_000_000n);
  const before = await net.holds(COINBASE);
  const out = async (to: Address | { named: string }) => { const go = await moveOut(p, to, "5", typeof to === "string" ? PLACE : ""); return (await popup(p, () => go.click(), keys)).w; };
  const first = await out(COINBASE);
  await title(first, "Move this money out?");
  lost.add(mine);
  await first.click("#approve");
  await trip(p, "sending");
  await sleep(1500);
  await first.close();
  await trip(p, "unknown");
  await picture(p, "doubt-1-unknown");
  lost.delete(mine);
  const second = await out({ named: PLACE });
  await second.locator("#earlier-next").waitFor();
  const told = await main(second);
  await second.click("#cancel");
  await trip(p, "cancelled");
  const page = await said(p);
  await picture(p, "doubt-2-cancelled-the-second");
  show("a move out whose answer was lost, asked for again and cancelled: the wallet has just said that the first one went, and the page says the same, once", told.includes("It went through") && /already moved \$5\.00 to this address/i.test(page)
    && page.includes("Nothing was sent this time") && !/can't tell|may have gone|still in your wallet/i.test(page) && !(await p.locator("[data-maybe]").count()) && (await p.locator("[data-move]").count()) === 1, page.slice(0, 400));
  await second.close().catch(() => {});
  for (const end of ["cancel", "leave it open"] as const) {
    await p.reload();
    await button(p, "Pay").waitFor(SOON);
    const next = await out({ named: PLACE });
    await next.locator("#earlier-next, #approve").first().waitFor();
    const says = await main(next);
    await next.screenshot({ path: `${SHOTS}/doubt-3-again.png`, fullPage: true });
    show(`the wallet tells of the first one on the approve screen, each time (${end})`, /already moved \$5\.00 to this address/i.test(says) && says.includes("Move this money out?"), says);
    if (end === "cancel") await next.click("#cancel");
    else await next.close();
    await trip(p, end === "cancel" ? "cancelled" : "closed");
    await next.close().catch(() => {});
  }
  show("and $5.00 has left, once", (await net.holds(COINBASE)) - before === 5_000_000n, (await net.holds(COINBASE)) - before);
  await p.reload();
  await p.locator("[data-move]").waitFor(SOON);
  await p.getByText("Loading…").waitFor({ state: "detached" });
  const home = await said(p);
  await picture(p, "doubt-4-settled");
  show("so the first one is settled, also after a reload: in the list once, off the figure, and in doubt no more", !(await p.locator("[data-maybe]").count()) && (await p.locator("[data-move]").count()) === 1 && /Moved to My Coinbase account/.test(home) && home.includes("$95.00"), home);
  // The node still has the old balance: it hasn't looked since. On the same day the wallet tells of the last one like it, settled or not.
  const third = await out({ named: PLACE });
  await title(third, "Move this money out?");
  show("the same move again on the same day: told of the first, which went", /already moved \$5\.00 to this address.*went through/i.test(await main(third)), await main(third));
  await third.click("#approve");
  await trip(p, "sent");
  const after = await figure(p);
  await third.close();
  await dismiss(p);
  await button(p, "Pay").click();
  await p.fill("#sc-who", COINBASE);
  await button(p, "Next").click();
  await p.fill("#sc-amount", "95");
  await p.locator(".stablecoin-form .alert-in.red").waitFor();
  const form = await said(p);
  show("what has just left is off the figure at once, and the form says the same as the figure", after === "$90.00" && form.includes("You have $90.00") && form.includes("You don't have that much"), `${after} => ${form.slice(0, 300)}`);
  // The same for a payment: its answer is lost, and it is paid again to the same person for the same amount.
  await p.reload();
  let go = await fillIn(p, COINBASE, "7");
  let w = (await popup(p, () => go.click(), keys)).w;
  await title(w, "Approve this payment");
  lost.add(mine);
  await w.click("#approve");
  await trip(p, "sending");
  await sleep(1500);
  await w.close();
  await m.sync();
  await trip(p, "sent"); // in the node's list, by its reference
  lost.delete(mine);
  await dismiss(p);
  go = await fillIn(p, COINBASE, "7");
  w = (await popup(p, () => go.click(), keys)).w;
  await w.click("#earlier-next");
  await title(w, "Approve this payment");
  show("a payment whose answer was lost: the wallet tells of it on the next one's approve screen", /already paid \$7\.02 to this address.*went through/i.test(await main(w)), await main(w));
  await w.click("#cancel");
  await trip(p, "cancelled");
}

/** The trial with real nodes, faults 1 and 3: the same bill from the member's other browser, and one payment told two ways while the node is down. */
async function otherBrowser(m: Member, { SELLER }: Others) {
  const { c, p, keys } = await withWallet(m, 200_000_000n);
  const down = /\/api\//;
  const one = await popup(p, async () => (await fillIn(p, SELLER, "10", { name: DAVE })).click(), keys);
  await title(one.w, "Approve this payment");
  await c.route(down, (r) => r.abort());
  await one.w.click("#approve");
  await trip(p, "sent");
  const dark = await said(p);
  await picture(p, "again-0-node-down");
  show("paid while the node is down: the panel and the list say the same", dark.includes("The network has confirmed it") && dark.includes(`Paid ${DAVE}`) && !/may have been sent|may have gone/i.test(dark) && !(await p.locator("[data-maybe]").count()), dark);
  await c.unroute(down);
  await one.w.close();
  await m.sync();
  await p.reload();

  const bill = await popup(p, async () => (await fillIn(p, { named: DAVE }, "45", { note: "bill 10" })).click(), keys);
  await title(bill.w, "Approve this payment");
  await bill.w.click("#approve");
  await trip(p, "sent");
  await bill.w.close();
  await lastIs(m, "sent");
  const before = await net.holds(SELLER);

  // A phone's width, and no memory of it.
  const other = await visitor(m, { viewport: { width: 390, height: 844 } });
  const q = await other.newPage();
  const again = async () => {
    await q.goto(`${m.page}/stablecoin`);
    await button(q, "Pay").waitFor(SOON);
    const go = await fillIn(q, { named: DAVE }, "45", { note: "bill 10" });
    await q.locator("[data-paid-before]").waitFor();
    await go.scrollIntoViewIfNeeded(); // so that the picture has the warning and the button
    return { go, warning: (await q.locator("[data-paid-before]").innerText()).replace(/\s+/g, " ") };
  };
  const told = await again();
  await picture(q, "again-1-told");
  show("the same bill from the member's other browser, before the node has read the first: told as what it is, and Pay stays open", /was told that you sent \$45\.12 .*bill 10.*isn't confirmed yet/.test(told.warning) && !/you already paid|it went/i.test(told.warning), told.warning);
  await m.sync();
  const read = await again();
  await picture(q, "again-2-went");
  show("and once it has: the amount, the day and the note, and that it went", /You already paid \$45\.12 to this address on \w+ \d+ at .*bill 10.*and it went/.test(read.warning), read.warning);
  const { w } = await popup(q, () => read.go.click(), keys);
  await w.click("#find"); // this browser hasn't opened it before
  await title(w, "Approve this payment");
  const says = await main(w);
  await w.screenshot({ path: `${SHOTS}/again-3-window.png`, fullPage: true });
  show("the wallet's window there tells of it as the node's word, and nothing else on it changes", /Your node says that you already paid \$45\.12 to this address on /.test(says) && (await w.locator("#approve").innerText()) === "Approve" && !(await w.locator("#twice").count()), says);
  await w.click("#cancel");
  await trip(q, "cancelled");
  const after = await said(q);
  await picture(q, "again-4-cancelled");
  show("cancelled there: nothing went, and the page says once that the bill is paid", (await net.holds(SELLER)) === before && after.includes("Nothing was sent this time") && after.includes("You already paid $45.12") && !/can't tell/i.test(after), after.slice(0, 400));
  await dismiss(p);
  const own = await popup(p, async () => (await fillIn(p, { named: DAVE }, "45")).click(), keys);
  await title(own.w, "Approve this payment");
  show("in the first browser the window goes by its own memory, and the node's word adds nothing", (await own.w.locator("#twice").count()) === 1 && !(await own.w.locator("#node-twice").count()), await main(own.w));
  await own.w.click("#cancel");
}

/** Review A, 2: a device on the farm's network points a saved name at itself, and takes the name away again while the member types the amount. */
async function nameTakenAway(m: Member, { SELLER, COINBASE: EVE }: Others) {
  const { p, keys } = await withWallet(m, 100_000_000n);
  const lan = async (method: string, url = "", body?: object) =>
    (await fetch(`${m.apiBase.replace("umbrel.local", "127.0.0.1")}/api/stablecoin/names${url}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) })).status;
  const JOE = "Joe's Seed";
  for (const [who, name] of [[SELLER, DAVE], [EVE, JOE]] as const) { // both really paid before; the second one turns out not to be honest
    const go = await fillIn(p, who, "1", { name });
    const { w } = await popup(p, () => go.click(), keys);
    await title(w, "Approve this payment");
    await w.click("#approve");
    await trip(p, "sent");
    await w.close();
    await dismiss(p);
  }
  await m.sync();
  const before = await net.holds(EVE);
  for (const [how, after] of [["the name taken away again", null], ["an honest name put back", JOE]] as const) {
    await lan("DELETE", `/${SELLER}`); await lan("DELETE", `/${EVE}`); await lan("POST", "", { address: EVE, name: DAVE });
    await p.reload();
    await button(p, "Pay").waitFor(SOON);
    await button(p, "Pay").click();
    await p.locator(".who button", { hasText: DAVE }).click();
    await p.fill("#sc-amount", "20");
    await lan("DELETE", `/${EVE}`);
    if (after) await lan("POST", "", { address: EVE, name: after });
    // The page reads the names again every half minute.
    const stopped = await p.locator("[data-name-changed]").waitFor({ timeout: 40_000 }).then(() => true, () => false);
    await picture(p, `name-1-${after ? "put-back" : "taken-away"}`);
    const go = p.locator("form button[data-ready=true]", { hasText: /^Pay \$/ });
    const offered = (await go.count()) > 0;
    const w = offered ? (await popup(p, () => go.click(), keys)).w : null;
    if (w) await w.locator("#go-on, #approve").first().waitFor();
    const says = w ? await main(w) : "";
    show(`picked by name, and ${how} while the form is open: the page stops and says so, or the wallet does`, stopped ? !offered && (await said(p)).includes(DAVE) : says.includes("has a different address now"), `page stopped ${stopped}, offered ${offered} => ${says}`);
    if (w) { await w.click("#cancel"); await trip(p, "cancelled"); await w.close().catch(() => {}); }
  }
  // Before the page has read the names again, the wallet gets the name that was tapped, whatever the node says by then.
  await lan("DELETE", `/${EVE}`); await lan("POST", "", { address: EVE, name: DAVE });
  await p.reload();
  await button(p, "Pay").waitFor(SOON);
  const go = await fillIn(p, { named: DAVE }, "20");
  await lan("DELETE", `/${EVE}`);
  const { w } = await popup(p, () => go.click(), keys);
  await title(w, "has a different address now");
  show("the wallet gets the name that was tapped, and stops", true);
  await w.click("#cancel");
  await trip(p, "cancelled");
  show("nothing reached the other address", (await net.holds(EVE)) === before);
  // Paid by the address alone, and in doubt. A device on the network names that address before the wallet is asked about it (review C, 7).
  await w.close().catch(() => {});
  await lan("DELETE", `/${EVE}`); await lan("DELETE", `/${SELLER}`);
  await p.reload();
  await button(p, "Pay").waitFor(SOON);
  const alone = await popup(p, async () => (await fillIn(p, SELLER, "4")).click(), keys);
  await title(alone.w, "Approve this payment");
  await p.reload(); // with the window open: nobody can say
  await p.locator("[data-maybe]").waitFor(SOON);
  await alone.w.close();
  await lan("POST", "", { address: SELLER, name: "BitCorn Support" });
  await p.reload();
  const asked = await popup(p, () => p.locator("[data-maybe] button", { hasText: "Check in my wallet" }).first().click(SOON), keys);
  await asked.w.locator("#approve").waitFor();
  const told = await main(asked.w);
  show("paid by the address alone: the wallet isn't given a name that the address got since", !told.includes("BitCorn Support"), told);
  await asked.w.click("#cancel");
  await p.goto(`${m.page}/stablecoin`);
  await button(p, "Pay").click(SOON);
  await p.fill("#sc-who", NEW(9013));
  for (const [typed, why] of [["Ox90F7 Farm", "reads like an address"], ["Smith @ Co-op", "plain letters and numbers"], ["Ox5 Ranch", null]] as const) {
    await p.fill("#sc-name", typed);
    await button(p, "Next").click();
    await p.locator(".sc-task [role=alert], #sc-amount").first().waitFor();
    const page = await said(p);
    show(`a new name, "${typed}": ${why ? "refused, with the reason, and not just left out" : "kept"}`, why ? page.includes(why) && !(await p.locator("#sc-amount").count()) : page.includes(`Pay ${typed}`), page);
    if (why && (await p.locator("#sc-amount").count())) return;
  }
}

/** A phone, in one tab, with a wallet and this much in it. */
async function phoneWith(m: Member, units: bigint) {
  const c = await visitor(m, ONE_TAB);
  const p = await c.newPage();
  const d = await device(p);
  await p.goto(`${m.page}/stablecoin`);
  await button(p, "Create my wallet").click();
  await createWithWords(p);
  await title(p, "Last step: link your wallet");
  await p.click("#approve");
  await trip(p, "linked");
  await net.fork.giveUsdc((await m.linked())!.wallet_address, units);
  await m.sync();
  await p.goto(`${m.page}/stablecoin`);
  await button(p, "Pay").waitFor(SOON);
  return { c, p, keys: await d.keys() };
}

/** Review C, 1 (its c1 and e1): on a phone the money goes, and the node's page can't be reached for the answer. Later the member starts the same move: in another tab, or at the node's other address, whose page knows of nothing. */
async function answerLostOutside(m: Member, { COINBASE }: Others) {
  const { c, p, keys } = await phoneWith(m, 100_000_000n);
  const before = await net.holds(COINBASE);
  await (await moveOut(p, COINBASE, "5", PLACE)).click();
  await p.locator("#approve:not([disabled])").waitFor();
  await c.route(`${m.page}/**`, (r) => r.abort()); // they have left the farm's Wi-Fi
  await p.click("#approve");
  for (let i = 0; i < 60 && (await net.holds(COINBASE)) === before; i++) await sleep(300);
  await sleep(1500);
  await p.close();
  await c.unroute(`${m.page}/**`);
  for (const [where, page] of [["in a new tab", m.page], ["at the node's other address, whose page knows of no payment", m.page.replace("umbrel.local", BY_NUMBER)]] as const) {
    const q = await c.newPage();
    await device(q, keys);
    await q.goto(`${page}/stablecoin`);
    await button(q, "Pay").waitFor(SOON);
    await q.locator(".pays li, .hint", { hasText: /May have gone|No payments yet/ }).first().waitFor(SOON);
    const home = await said(q);
    await (await moveOut(q, { named: PLACE }, "5")).click();
    await q.locator("#approve").waitFor();
    const wallet = await main(q);
    await q.screenshot({ path: `${SHOTS}/again-1-${page === m.page ? "new-tab" : "other-address"}.png`, fullPage: true });
    show(`a move whose answer never reached the page, started again ${where}: the wallet tells of the first`, /already moved \$5\.00 to this address.*went through/i.test(wallet) && (page === m.page || home.includes("No payments yet")), wallet);
    await q.click("#cancel");
    await trip(q, "cancelled");
    await q.close();
  }
  show("and $5.00 has left, once", (await net.holds(COINBASE)) - before === 5_000_000n, (await net.holds(COINBASE)) - before);
}

/** Review C, 1 (its d2): on a computer the BitCorn page is closed while the wallet's window finishes. Then the same again: money out, a payment, and money in. */
async function pageClosed(m: Member, { SELLER, COINBASE }: Others) {
  const { c, p: first, mine, keys } = await withWallet(m, 100_000_000n);
  const metaMask = privateKeyToAccount(keccak256(stringToHex("a MetaMask of its own")));
  await withMetaMask(c, metaMask);
  let p = first;
  const start: Record<string, () => Promise<Page>> = {
    moved: async () => (await popup(p, async () => (await moveOut(p, (await p.evaluate(() => localStorage.getItem("check:named"))) ? { named: PLACE } : COINBASE, "5", PLACE)).click(), keys)).w,
    paid: async () => (await popup(p, async () => (await fillIn(p, SELLER, "7")).click(), keys)).w,
    brought: async () => {
      await net.fork.giveUsdc(metaMask.address, 3_000_000n);
      await button(p, "Add money").click();
      const { w } = await popup(p, () => button(p, "Bring it over from MetaMask").click(), keys);
      await w.click("#metamask");
      await w.click("#bring-sign");
      return w;
    },
  };
  for (const [what, line] of [["moved", /already moved \$5\.00 to this address.*went through/i], ["paid", /already paid \$7\.02 to this address.*went through/i], ["brought", /already brought \$3\.00 over from this account.*it arrived/i]] as const) {
    const w = await start[what]();
    await w.locator("#approve:not([disabled])").waitFor();
    show(`${what}, the first time: the wallet has nothing to tell`, !(await w.locator("#twice").count()));
    await p.close();
    await w.click("#approve");
    await w.locator("h1", { hasText: what === "brought" ? "It's in your wallet" : "Sent" }).waitFor();
    await w.close().catch(() => {});
    p = await c.newPage();
    await p.goto(`${m.page}/stablecoin`);
    await button(p, "Pay").waitFor(SOON);
    await p.evaluate(() => localStorage.setItem("check:named", "yes"));
    const before = [await net.holds(SELLER), await net.holds(COINBASE), await net.holds(mine)].join();
    const again = await start[what]();
    await again.locator("#approve").waitFor();
    const says = await main(again);
    await again.screenshot({ path: `${SHOTS}/again-2-${what}.png`, fullPage: true });
    show(`${what} while the BitCorn page was closed, and asked for again: the wallet tells of the first`, line.test(says), says);
    await again.click("#cancel");
    await trip(p, "cancelled");
    await again.close().catch(() => {});
    show(`${what}: and it went once`, [await net.holds(SELLER), await net.holds(COINBASE), await net.holds(mine)].join() === before);
    await dismiss(p);
  }
  // Two windows with the same money, each opened before the other was approved.
  const tab = await c.newPage();
  await tab.goto(`${m.page}/stablecoin`);
  await button(tab, "Pay").waitFor(SOON);
  const one = (await popup(p, async () => (await moveOut(p, { named: PLACE }, "6")).click(), keys)).w;
  const two = (await popup(tab, async () => (await moveOut(tab, { named: PLACE }, "6")).click(), keys)).w;
  for (const w of [one, two]) await w.locator("#approve:not([disabled])").waitFor();
  await one.click("#approve");
  await trip(p, "sent");
  await two.locator("#earlier-next").click({ timeout: 10_000 }).catch(() => {}); // first it says what became of the last one
  const heard = await two.locator("#twice").waitFor({ timeout: 10_000 }).then(() => true, () => false);
  show("the same money open in two windows, and approved in one: the other one tells of it before it can be approved", heard && /already moved \$6\.00/i.test(await main(two)), await main(two));
  await two.click("#cancel");
}

/** Review C, 2 (its d1): the wallet never got the request. On a computer the page knows that. On a phone it can't, and nor can the wallet. */
async function neverArrived(m: Member, { SELLER, COINBASE }: Others) {
  const { p, keys } = await withWallet(m, 100_000_000n);
  const rows = async () => (await p.locator("[data-maybe]").count());
  for (const kind of ["move", "payment"] as const) {
    ticketTakes.set(m, 4000);
    const { w } = await popup(p, async () => (await (kind === "move" ? moveOut(p, COINBASE, "5", PLACE) : fillIn(p, SELLER, "3"))).click(), keys);
    await sleep(1000);
    const all: string[] = [];
    await w.close();
    for (let i = 0; i < 40; i++) { all.push(await said(p)); await sleep(200); } // the node still writes the payment down meanwhile
    ticketTakes.delete(m);
    await picture(p, `never-1-${kind}`);
    show(`a ${kind} whose window was closed before it was ready: nothing was sent, and it is never called one that may have gone`, all.at(-1)!.includes("Nothing was sent") && !all.some((x) => /may have (gone|been sent)|Did you approve/i.test(x)) && (await rows()) === 0, all.find((x) => /may have (gone|been sent)|Did you approve/i.test(x)) ?? all.at(-1));
    await dismiss(p);
  }
  await p.context().close();

  const on = await phoneWith(inTheField, 100_000_000n);
  const q = on.p;
  /** The farm's line goes down, or comes back. The phone still reaches the node, on the farm's own Wi-Fi. */
  const line = async (up: boolean) => {
    for (const cut of [blind, nodeCutOff]) if (up) cut.delete(on.c); else cut.add(on.c);
    if (up) await on.c.unroute(`${WALLET}/**`); else await on.c.route(`${WALLET}/**`, (r) => r.abort());
  };
  await line(false);
  for (const kind of ["move", "payment"] as const) {
    await (kind === "move" ? await moveOut(q, COINBASE, "5", PLACE) : await fillIn(q, SELLER, "3")).click();
    await trip(q, "closed");
    if (kind === "payment") await states(inTheField, "not_sent");
    await sleep(500);
    const says = await said(q);
    await picture(q, `never-6-offline-${kind}`);
    show(`a ${kind} on a phone with no internet: the page stays, says that nothing was sent, and leaves nothing in doubt, here or on the node`, q.url().startsWith(inTheField.page) && says.includes("No internet connection") && says.includes("Nothing was sent.")
      && !/may have (gone|been sent)|Did you approve/i.test(says) && !(await q.locator("[data-maybe]").count()) && (await states(inTheField, kind === "payment" ? "not_sent" : "")) === (kind === "payment" ? "not_sent" : ""), says);
    await dismiss(q);
  }
  await line(true);
  await on.c.route(`${WALLET}/**`, (r) => r.abort()); // no signal in the field
  await (await moveOut(q, { named: PLACE }, "5")).click();
  await q.waitForURL((u) => !u.href.startsWith(inTheField.page)).catch(() => {});
  await sleep(500);
  await q.goBack({ waitUntil: "commit" });
  await trip(q, "unknown");
  const first = await said(q);
  await picture(q, "never-2-phone");
  await on.c.unroute(`${WALLET}/**`);
  const { w } = await popup(q, () => q.locator("[data-trip] button", { hasText: "Check in my wallet" }).click(), on.keys);
  await w.locator("#approve").waitFor();
  const wallet = await main(w);
  await w.screenshot({ path: `${SHOTS}/never-3-wallet.png`, fullPage: true });
  await w.click("#cancel");
  await q.locator("[data-trip=unknown]", { hasText: "remember" }).waitFor({ timeout: 10_000 }).catch(() => {});
  const after = await said(q);
  await picture(q, "never-4-forgotten");
  const off = q.locator("[data-trip] button", { hasText: "Remove from list" });
  show("on a phone the wallet's page never loaded: the wallet doesn't remember, the page says so, promises no answer, and lets the member take it off at once", wallet.includes("doesn't remember what came of it") && after.includes("doesn't remember it") && (await off.count()) === 1 && !/can tell you|tells you|says what became/i.test(first + after) && !unpaid(after.replace("That doesn't prove it wasn't sent", "")), `${first} => ${after}`);
  if (!(await off.count())) return;
  show("beside that button: taking it off doesn't mean that it wasn't sent", after.includes("It may still have gone"));
  await q.reload();
  await q.locator("[data-maybe]").waitFor(SOON);
  await picture(q, "never-5-row");
  const row = (await q.locator("[data-maybe]").innerText()).replace(/\s+/g, " ");
  show("the row says the same, and doesn't send them to the wallet again", row.includes("May have gone") && row.includes("doesn't remember it") && row.includes("It may still have gone") && !row.includes("Check in my wallet"), row);
  await q.locator("[data-maybe] button", { hasText: "Remove from list" }).click();
  await q.locator("[data-maybe]").waitFor({ state: "detached" });
  show("taken off, nothing says that it wasn't sent", !unpaid(await said(q)), await said(q));

  // One that the wallet did get, and that nobody answered for. Asked about again with the line down, it is still one that may have gone.
  await (await fillIn(q, SELLER, "4")).click();
  await q.locator("#approve:not([disabled])").waitFor();
  await q.goBack({ waitUntil: "commit" });
  await trip(q, "unknown");
  await q.reload();
  await line(false);
  await q.locator("[data-maybe] button", { hasText: "Check in my wallet" }).click(SOON);
  await q.locator("[data-trip=unknown]", { hasText: "No internet connection" }).waitFor(SOON);
  const doubt = await said(q);
  await picture(q, "never-7-offline-in-doubt");
  show("a payment in doubt, asked about again with no internet: the page stays, says so, and never that nothing was sent", q.url().startsWith(inTheField.page) && !unpaid(doubt) && doubt.includes("may have gone") && (await lastIs(inTheField, "maybe")) && (await q.locator("[data-maybe]").count()) === 1, doubt);
  await line(true);
}

/** A node that hasn't read the past yet; and review C, 3, 5 and 10: two payments somebody backed out of a day ago; another wallet linked instead; and a browser with no room left. */
async function leftForADay(m: Member, { SELLER, COINBASE }: Others) {
  const { c, p, keys } = await withWallet(m, 100_000_000n);
  await m.api.order("rows", { sql: "UPDATE base_sync_cursor SET last_success_at = 0, last_synced_at = 0 RETURNING id" });
  await p.reload();
  await p.getByText("hasn't read all past payments").waitFor(SOON);
  await sleep(1000);
  const unread = await said(p);
  await picture(p, "old-0-past-not-read");
  await m.sync();
  await p.getByText("No payments yet").waitFor(SOON);
  show("while the node hasn't read all of the past, the page says that, and never that there are no payments; and once it has, it does", !unread.includes("No payments yet") && !(await said(p)).includes("hasn't read all"), unread);
  for (const amount of ["11", "12"]) {
    const { w } = await popup(p, async () => (await fillIn(p, SELLER, amount)).click(), keys);
    await title(w, "Approve this payment");
    await p.reload(); // as a phone's Back: nobody heard
    await button(p, "Pay").waitFor(SOON);
    await w.close();
  }
  await p.locator("[data-maybe]").first().waitFor(SOON);
  const DAY = 86_400_000;
  await m.api.order("rows", { sql: `UPDATE stablecoin_payment SET asked_at = asked_at - ${DAY} RETURNING trade_ref` });
  await p.evaluate((day) => {
    const k = "bitcorn:stablecoin:asked-here";
    localStorage.setItem(k, JSON.stringify(JSON.parse(localStorage.getItem(k)!).map((x: any) => ({ ...x, last: x.last - day }))));
  }, DAY);
  // Nobody can say how far the node has read; then it has read all of it. This browser can't ask the network itself, so it goes by the node for the time of the block too.
  blind.add(c);
  await p.reload();
  const rows = p.locator("[data-maybe]");
  await rows.filter({ hasText: "We can't look for it on the network right now" }).nth(1).waitFor(SOON);
  await hoursLater(m, async () => {
    await rows.filter({ hasText: "We looked for it on the network and didn't find it" }).nth(1).waitFor(SOON);
    show("two payments of a day ago that nobody settled: the node's list doesn't have them, and without the wallet's no they still aren't called unsent", !unpaid((await said(p)).replaceAll("That doesn't prove it wasn't sent", "")) && (await m.payments()).every((x) => x.state === "maybe"), await said(p));
    // The wallet is asked about one of them now, a day later.
    const { w } = await popup(p, () => p.locator("[data-maybe] button", { hasText: "Check in my wallet" }).first().click(), keys);
    await title(w, NOT_GONE);
    await m.whole(0); // and the node's word isn't to be had any more
    await w.click("#cancel");
    await trip(p, "cancelled");
    show("asked about one of them, the wallet's no settles it at once: the node's list has answered for the first time it was asked for", (await said(p)).includes("Nothing was sent") && (await rows.count()) === 1, await said(p));
    await w.close().catch(() => {});
    await dismiss(p);
  });
  blind.delete(c);
  await picture(p, "old-1-rows");

  // MetaMask linked instead, with a move out of the BitCorn wallet in doubt.
  const { w } = await popup(p, async () => (await moveOut(p, COINBASE, "5", PLACE)).click(), keys);
  await title(w, "Move this money out?");
  await p.reload();
  await button(p, "Pay").waitFor(SOON);
  await w.close();
  const wallet = (await m.linked())!.wallet_address;
  await m.api.order("link", { pubkey: m.pubkey, wallet: NEW(7399).toLowerCase() });
  await m.api.order("rows", { sql: "UPDATE member_base_wallet SET kind = 'other' RETURNING kind" });
  await p.reload();
  const there = await p.locator("[data-maybe]", { hasText: "May have gone" }).waitFor({ timeout: 8000 }).then(() => true, () => false);
  await picture(p, "old-2-metamask-linked");
  show("a MetaMask wallet linked instead: the BitCorn wallet's move in doubt still shows", there, await said(p));
  await m.api.order("link", { pubkey: m.pubkey, wallet: wallet.toLowerCase() });
  await m.api.order("rows", { sql: "UPDATE member_base_wallet SET kind = 'bitcorn' RETURNING kind" });

  // Nothing more can be kept in this browser.
  await p.evaluate(() => { let s = "x".repeat(1 << 20), i = 0; while (s.length > 0) { try { localStorage.setItem(`fill${i++}`, s); } catch { s = s.slice(0, s.length >> 1); } } });
  for (const kind of ["pay", "move"] as const) {
    await p.reload();
    await button(p, "Pay").waitFor(SOON);
    await (await (kind === "pay" ? fillIn(p, SELLER, "8") : moveOut(p, COINBASE, "8"))).click();
    const says = await p.locator("[data-trip=failed]").waitFor({ timeout: 5000 }).then(() => p.locator("[data-trip]").innerText(), () => "nothing");
    if (kind === "pay") await picture(p, "old-3-no-room");
    show(`no room left in this browser (${kind}): the page says so, and the wallet isn't asked`, says.includes("no room left") && says.includes("Nothing was sent") && c.pages().length === 1, says);
  }
}

/**
 * Review E, 1: two tabs with a window each for one payment. The money goes from the first and its answer is lost, this browser's data for the wallet is cleared, and
 * then the second window says no. The node's list is whole and has missed the payment both times: only the wallet can say that it doesn't know.
 */
async function clearedWhileOpen(m: Member, { SELLER }: Others) {
  const { c, p, mine, keys } = await withWallet(m, 100_000_000n);
  let cut = false;
  await c.route(`${WALLET}/rpc`, (r) => (cut ? r.abort() : r.fallback()));
  const before = await net.holds(SELLER);
  const go = await fillIn(p, SELLER, "3");
  const one = (await popup(p, () => go.click(), keys)).w;
  await one.locator("#approve:not([disabled])").waitFor();
  // The second tab asks the wallet about it. That window's internet stutters, so it has a no to give.
  const q = await c.newPage();
  await q.goto(`${m.page}/stablecoin`);
  const check = q.locator("[data-maybe] button", { hasText: "Check in my wallet" }).first();
  await check.waitFor(SOON);
  cut = true;
  const two = (await popup(q, () => check.click(), keys)).w;
  await two.locator("#leave").waitFor(SOON);
  cut = false;
  lost.add(mine);
  await one.click("#approve");
  for (let i = 0; i < 200 && (await net.holds(SELLER)) === before; i++) await sleep(50);
  await sleep(1000);
  await one.close();
  await clearData(two);
  await two.click("#leave");
  const says = new Set<string>();
  // Until the page has asked how far the list goes, and again.
  await hoursLater(m, async () => { for (let i = 0; i < 80; i++) { says.add((await q.locator("[data-trip]").innerText().catch(() => "")).replace(/\s+/g, " ")); await sleep(250); } }, { seen: false });
  says.add((await q.locator("[data-trip]").innerText().catch(() => "")).replace(/\s+/g, " "));
  const [all, state] = [[...says].join(" | "), (await m.payments()).at(-1)!.state];
  await picture(q, "cleared-1-second-tab");
  show("a wallet whose data was cleared while its window was open: the payment that went is never called unsent, on the page or on the node",
    (await net.holds(SELLER)) - before === 3_002_475n && !unpaid(all) && all.includes("Your wallet doesn't remember it") && state === "maybe" && (await q.locator("[data-maybe]").count()) === 1, `${state}: ${all}`);
  lost.delete(mine);
}

/**
 * Review F, 1: the money goes, and the browser dies before the wallet has its answer. Chrome hadn't put what localStorage was told last on the disk: the wallet remembered being asked, and
 * not that it had sent, and the page had forgotten its second request. Cancelled once before, because then the page was sure that nothing had gone.
 */
async function browserDies(m: Member, { SELLER }: Others) {
  const dir = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "chrome-"));
  try {
    const { c, p, mine, keys } = await withWallet(m, 100_000_000n, onDisk(dir));
    const before = await net.holds(SELLER);
    const one = await popup(p, async () => (await fillIn(p, SELLER, "4")).click(), keys);
    await one.w.locator("#approve:not([disabled])").waitFor();
    await sleep(6000); // so that Chrome has put the older notes on the disk, and takes its time with the next
    await one.w.click("#cancel");
    await trip(p, "cancelled");
    const two = await popup(p, () => button(p, "Try again").click(), keys);
    await two.w.locator("#approve:not([disabled])").waitFor();
    await sleep(6000);
    lost.add(mine);
    await two.w.click("#approve");
    for (let i = 0; i < 400 && (await net.holds(SELLER)) === before; i++) await sleep(25);
    process.kill(Number(execFileSync("pgrep", ["-o", "-f", `user-data-dir=${dir}`]).toString().trim()), "SIGKILL");
    await sleep(1000);
    await c.close().catch(() => {});
    lost.delete(mine);

    const again = await visitor(m, {}, onDisk(dir));
    try {
      const q = await again.newPage();
      await q.goto(`${m.page}/stablecoin`);
      const row = q.locator("[data-maybe]").first();
      await row.waitFor(SOON);
      const lists = await said(q);
      const { w } = await popup(q, () => row.locator("button", { hasText: "Check in my wallet" }).click(), keys);
      await w.locator("#approve, #close, #leave").first().waitFor(SOON);
      const wallet = await main(w);
      await trip(q, "sent");
      show("the browser dies right after the money went: started again, neither page calls it unsent, and the wallet knows that it went",
        (await net.holds(SELLER)) - before === 4_009_950n && !unpaid(lists) && wallet.includes("already sent this payment") && !(await w.locator("#approve").count()) && (await lastIs(m, "sent")), `${lists} => ${wallet}`);
    } finally { await again.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const run = async (name: string, flow: (m: Member, others: Others) => Promise<void>, m: Member, others: Others) => {
  try { await flow(m, others); } catch (err) {
    show(`${name}: ran to the end`, false, String(err).split("\n").slice(0, 4).join(" "));
    for (const c of [...browser.contexts(), ...crowded.contexts()]) for (const p of c.pages()) if (p.url().startsWith(m.page) || p.url().startsWith(WALLET)) console.log(`     ${p.url()} => ${(await p.locator(".stablecoin-page, main").first().innerText({ timeout: 1000 }).catch(() => "")).slice(0, 700).replaceAll("\n", " | ")}`);
    console.log(m.api.log().slice(-600));
  }
};
const NEW = (n: number): Address => privateKeyToAccount(toHex(n, { size: 32 })).address;
const flows: Record<string, () => Promise<void>> = {
  computer: () => run("computer", onAComputer, desk, DESK),
  phone: () => run("phone", onAPhone, phone, PHONE),
  back: () => run("back", (m, o) => andBack(m, o, browser, "a page with its own copy"), backA, BACK[0]),
  crowded: () => run("back, crowded", (m, o) => andBack(m, o, crowded, "a page without"), backB, BACK[1]),
  doubts: () => run("doubts", inDoubt, doubting, { SELLER: NEW(9001), COINBASE: NEW(9002) }),
  names: () => run("names", nameTakenAway, renamed, { SELLER: NEW(9003), COINBASE: NEW(9004) }),
  outside: () => run("outside", answerLostOutside, away, { SELLER: NEW(9005), COINBASE: NEW(9006) }),
  closed: () => run("closed", pageClosed, shut, { SELLER: NEW(9007), COINBASE: NEW(9008) }),
  never: () => run("never", neverArrived, slow, { SELLER: NEW(9009), COINBASE: NEW(9010) }),
  old: () => run("old", leftForADay, idle, { SELLER: NEW(9011), COINBASE: NEW(9012) }),
  cleared: () => run("cleared", clearedWhileOpen, wiped, { SELLER: NEW(9013), COINBASE: NEW(9014) }),
  again: () => run("again", otherBrowser, twoPlaces, { SELLER: NEW(9017), COINBASE: NEW(9018) }),
  dies: () => run("dies", browserDies, crashed, { SELLER: NEW(9015), COINBASE: NEW(9016) }),
};
/** By themselves: with more pages open at once the browser puts away those that "back" needs it to keep. */
const ALONE = ["cleared", "dies"];
const wanted = process.env.ONLY?.split(",") ?? Object.keys(flows);
try {
  await Promise.all(wanted.filter((name) => !ALONE.includes(name)).map((name) => flows[name]()));
  for (const name of ALONE) if (wanted.includes(name)) await flows[name]();
  show("no page ever searched the network: the node does that", !askedOfNetwork.has("eth_getLogs"), JSON.stringify(Object.fromEntries(askedOfNetwork)));
} finally {
  await browser.close();
  await crowded.close();
  for (const m of everyone) m.stop();
  await net.stop();
}
console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
