// With the wallet's one setting unset, and on the treasury even when it is set, the app does what the new MetaMask page ("design A") did before the BitCorn
// wallet was in it, but for the MetaMask payment fix (#559) that came after. Both versions run side by side, web build and API, against the same local copy of the network and the same
// made-up MetaMask: what the page holds, what it asks its node, what the node answers and what MetaMask is asked must be the same.
//   node checks/off.ts <the commit before>
// That is 41297089, the page this wallet was built on, with develop as it was just before #559:
//   node checks/off.ts $(git merge-tree --write-tree 41297089 bc5915a1)
// Once the page is in develop, compare with develop itself. What has changed on this walk since is looked at by itself: each payment has a reference of its own (#559), and so it isn't called the note's code any more; and its details say when it was.
import { chromium, type Page } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createTestClient, hexToString, http, keccak256, stringToHex, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { PUBLIC_RPC, ROOT } from "../local/fork.ts";
import { CHAIN_ID, MAINNET_ON, NETWORK, ROUTER } from "../src/config.ts";
import { buildWeb, serveMember, serveNetwork, TREASURY, WALLET, type Member } from "../local/app.ts";

const before = process.argv[2];
if (!before) throw new Error("which commit to compare with?");
const REPO = path.resolve(ROOT, "..");
const old = mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR ? `${process.env.CLAUDE_JOB_DIR}/tmp` : tmpdir(), "before-"));
execFileSync("bash", ["-c", 'git -C "$1" archive "$2" app/web app/api | tar -x -C "$3"', "-", REPO, before, old]);
for (const p of ["app/web", "app/api"]) symlinkSync(path.join(REPO, p, "node_modules"), path.join(old, p, "node_modules"));

const MEMBER = `02${"c3".repeat(32)}`;
const SELLER: Address = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const metaMask = privateKeyToAccount(keccak256(stringToHex("the one MetaMask here"))); // no small number: strangers put code on those accounts on the live networks
let failed = 0;
const show = (name: string, ok: boolean, detail = "") => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  [${detail}]` : ""}`); };

const net = await serveNetwork();
await net.fork.giveUsdc(metaMask.address, 500_000_000n);
// And no ETH: the page then has the most of MetaMask's words. None at all: the copy inherits what somebody once sent this account on the live test network, and a crumb counts as none only on the new page.
await createTestClient({ chain: NETWORK.chain, mode: "anvil", transport: http(net.fork.url) }).setBalance({ address: metaMask.address, value: 0n });
mkdirSync(path.join(ROOT, ".run"), { recursive: true });
const webs = { was: buildWeb(path.join(old, "app/web"), path.join(ROOT, ".run/web-before")), is: buildWeb() };
const browser = await chromium.launch({
  executablePath: `${homedir()}/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome`,
  args: ["--host-resolver-rules=MAP umbrel.local 127.0.0.1, MAP * ~NOTFOUND , EXCLUDE localhost"],
});

const CORN = keccak256(stringToHex("corn"));
/** When a payment was, in its details: 1.18.55 had a time there, the page of 2026-12-22 had none, and review I gave it back. */
const DATED = /<div><dt>(When|Your node saw it)<\/dt><dd>[^<]+<\/dd><\/div>/g;
/** What differs between any two runs, whatever the version: ports, the clock, one-time codes. And what #559 changed: the second half of a reference, and what it is called. */
const same = (s: string) => s.replaceAll(/:87\d\d/g, ":PORT").replaceAll(/\b\d+ seconds? ago/g, "N seconds ago").replaceAll(/Nonce: \w+|"nonce":"\w+"/g, "NONCE")
  .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME").replaceAll(/"(\w+_at|staleness_seconds|as_of_block_number|last_synced_block_number|discovered_at)":\d+/g, '"$1":N').replaceAll(/0x[0-9a-f]{130}\b/g, "SIGNATURE")
  .replaceAll("<dt>Note's code</dt>", "<dt>Reference</dt>").replaceAll(DATED, "").replaceAll(new RegExp(`(${CORN.slice(2, 34)})[0-9a-f]{32}`, "g"), "$1REST");

const BUYING = "buying USDC";
/** Everything one version did on its way through the page. */
async function walk(m: Member, on = false): Promise<Map<string, string>> {
  const seen = new Map<string, string>();
  const c = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  c.setDefaultTimeout(20_000);
  const p: Page = await c.newPage();
  const asked: string[] = [];
  const wallet: string[] = [];
  await p.exposeFunction("sign", (message: `0x${string}`) => metaMask.signMessage({ message: { raw: message } }));
  await p.exposeFunction("note", (what: string) => { wallet.push(what.replace(/(personal_sign \[")(0x[0-9a-f]+)/, (_, a, hex) => a + hexToString(hex))); });
  await p.addInitScript(([base, address, chain]) => {
    (window as any).__API_BASE__ = base;
    localStorage.setItem("bitcorn_theme", "dark");
    localStorage.setItem("bitcorn_setup_done", "1");
    const answers: Record<string, (params: any[]) => unknown> = {
      eth_requestAccounts: () => [address], eth_accounts: () => [address], eth_chainId: () => chain, net_version: () => String(Number(chain)), wallet_switchEthereumChain: () => null,
      wallet_requestPermissions: () => [{ parentCapability: "eth_accounts" }], wallet_getPermissions: () => [{ parentCapability: "eth_accounts" }],
      personal_sign: ([message]) => (window as any).sign(message),
      wallet_getCapabilities: () => ({ [chain]: { atomic: { status: "supported" } } }),
      wallet_sendCalls: () => ({ id: "0x01" }), wallet_getCallsStatus: () => ({ version: "2.0.0", id: "0x01", chainId: chain, atomic: true, status: 100 }),
    };
    const provider = {
      isMetaMask: true, _metamask: { isUnlocked: async () => true }, isConnected: () => true, on() { return this; }, removeListener() { return this; }, once() { return this; }, emit() {}, chainId: chain, selectedAddress: address,
      async request({ method, params = [] }: { method: string; params?: any[] }) {
        if (/sign|send/i.test(method)) (window as any).note(`${method} ${JSON.stringify(params)}`);
        if (!answers[method]) throw Object.assign(new Error(`no ${method}`), { code: 4200 });
        return answers[method](params);
      },
    };
    (window as any).ethereum = provider;
    const announce = () => dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info: { uuid: "350670db-19fa-4704-a166-e52e178b59d2", name: "MetaMask", icon: "data:image/svg+xml,", rdns: "io.metamask" }, provider }) }));
    addEventListener("eip6963:requestProvider", announce);
    announce();
  }, [m.apiBase, metaMask.address, toHex(CHAIN_ID)] as const);
  await c.route(`${PUBLIC_RPC}/**`, async (r) => {
    const answer = await fetch(net.fork.url, { method: "POST", headers: { "content-type": "application/json" }, body: r.request().postData()! });
    await r.fulfill({ headers: { "access-control-allow-origin": "*", "content-type": "application/json" }, body: await answer.text() });
  });
  await c.route("**/api/subscription/status", (r) => r.fulfill({ headers: { "access-control-allow-origin": m.page }, json: { applicable: false, reason: "no_channel" } }));
  p.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/stablecoin")) asked.push(`${r.method()} ${u.pathname}${u.search} ${r.postData() ?? ""}`); });
  const look = async (name: string) => { await p.waitForTimeout(500); seen.set(`the page: ${name}`, await p.locator(".stablecoin-page").evaluate((e) => e.outerHTML)); };
  const tap = (name: string | RegExp) => p.getByRole("button", { name, exact: typeof name === "string" }).first().click();

  await p.goto(`${m.page}/stablecoin`);
  if (on) await tap("I already use MetaMask");
  await p.getByRole("button", { name: "Link MetaMask" }).waitFor();
  await look("no wallet yet");
  await tap("Link MetaMask");
  await p.getByRole("button", { name: "Yes, sign in MetaMask" }).waitFor();
  await look("the wallet to link");
  await tap("Yes, sign in MetaMask");
  await p.getByText("Your balance", { exact: true }).waitFor();
  await m.api.order("sync", { router: ROUTER, feeBps: 25, block: 1, balances: [[metaMask.address.toLowerCase(), "500000000"]], events: PAST });
  await p.reload();
  await p.getByRole("button", { name: "Pay again" }).first().waitFor();
  await look("linked, with payments");
  await tap("Details");
  await look("a payment's details");
  await tap("Get paid"); await look("get paid"); await tap("Close");
  // The one wanted difference: on a test network nobody buys real USDC any more.
  await tap("Add USDC");
  const [buys, refused] = [p.getByText("Continue to Coinbase"), p.getByText("nothing was bought")];
  await buys.or(refused).first().waitFor();
  seen.set(BUYING, (await buys.count()) ? "Coinbase" : "refused");
  await tap((await buys.count()) ? "Cancel" : "Close");
  await p.locator(".wline summary").first().click();
  await look("manage");
  await tap("Use a different wallet"); await look("use a different wallet"); await tap("Keep this wallet");
  await tap("Send"); await look("send: who");
  await p.fill("#sc-who", SELLER);
  await tap("Next");
  await p.fill("#sc-amount", "20");
  await p.fill("#sc-note", "corn");
  if (await p.getByRole("button", { name: "Connect MetaMask to send" }).count()) { await tap("Connect MetaMask to send"); await p.getByRole("button", { name: "Next: check it" }).waitFor(); }
  await look("send: how much");
  await tap("Next: check it"); await p.waitForTimeout(900); await look("send: check");
  await tap(/^Send 20/);
  await p.waitForFunction(() => /Waiting for it to go through/.test(document.body.innerText));
  await look("send: asked of MetaMask");
  seen.set("what MetaMask was asked to sign or send", wallet.join("\n"));
  // The page polls by the clock, so how often it asked can differ by one. What it asked can't.
  seen.set("what the page asked its node", [...new Set(asked)].join("\n"));
  await c.close();
  const call = async (method: string, url: string, body?: object) => { const r = await fetch(`${m.apiBase.replace("umbrel.local", "127.0.0.1")}${url}`, { method, headers: { "content-type": "application/json", origin: m.page }, ...(body ? { body: JSON.stringify(body) } : {}) }); return `${r.status} ${await r.text()}`; };
  for (const [method, url, body] of [["GET", "/api/stablecoin/wallet"], ["GET", "/api/stablecoin/settlements?limit=50"], ["GET", "/api/stablecoin/balance"], ["GET", "/api/stablecoin/contract-state"], ["GET", "/api/stablecoin/sync-cursor"],
    ["POST", "/api/stablecoin/wallet", { message: "no", signature: "0x" }], ["POST", "/api/stablecoin/wallet/challenge", { wallet_address: SELLER }], ["DELETE", "/api/stablecoin/wallet"], ["GET", "/api/stablecoin/wallet"]] as [string, string, object?][]) {
    seen.set(`the node: ${method} ${url} ${seen.size}`, await call(method, url, body));
  }
  return seen;
}
const PAST = [[metaMask.address, SELLER], [SELLER, metaMask.address]].map(([senderAddress, recipientAddress], i) => ({
  blockNumber: 100 + i, txHash: toHex(50 + i, { size: 32 }), logIndex: 0, senderAddress, recipientAddress, amountUnits: "5000000", feeUnits: "12500", tradeRef: toHex(9 + i, { size: 32 }),
}));

try {
  for (const [who, pubkey, wallet] of [["a member, with the setting unset", MEMBER, null], ["the treasury, with the setting on", TREASURY, WALLET]] as const) {
    const [was, is] = await Promise.all([
      serveMember(net, webs.was, { pubkey, page: 8770, api: 8771, wallet, from: old }), serveMember(net, webs.is, { pubkey, page: 8772, api: 8773, wallet }),
    ]);
    try {
      const [a, b] = await Promise.all([walk(was), walk(is)]);
      show(MAINNET_ON ? `${who}: USDC can be bought, as before` : `${who}: on a test network, buying real USDC is refused`, b.get(BUYING) === (MAINNET_ON ? "Coinbase" : "refused"), `${a.get(BUYING)}, ${b.get(BUYING)}`);
      for (const x of [a, b]) x.delete(BUYING);
      const differ = [...a.keys()].filter((k) => same(a.get(k)!) !== same(b.get(k) ?? "missing"));
      show(`${who}: ${a.size} things looked at, all the same as before`, a.size === b.size && differ.length === 0, differ.join("; "));
      for (const k of differ) {
        const [x, y] = [same(a.get(k)!), same(b.get(k) ?? "missing")];
        const at = [...x].findIndex((ch, i) => ch !== y[i]);
        console.log(`     ${k}\n       was …${x.slice(Math.max(0, at - 60), at + 160)}\n       is  …${y.slice(Math.max(0, at - 60), at + 160)}`);
      }
      const signed = a.get("what MetaMask was asked to sign or send")!;
      show(`${who}: MetaMask was really asked, to link and to pay`, signed.includes("personal_sign") && signed.includes("wallet_sendCalls"), signed.length + " characters");
      const now = b.get("what MetaMask was asked to sign or send")!;
      show(`${who}: the reference starts with half of the note's code, and isn't the whole of it`, now.includes(CORN.slice(2, 34)) && !now.includes(CORN.slice(2)));
      const details = "the page: a payment's details";
      show(`${who}: a payment's details say when it was`, b.get(details)!.match(DATED)?.length === 1);
      show(`${who}: nothing says "BitCorn wallet"`, ![...b.values()].some((v) => /bitcorn.wallet/i.test(v)));
    } finally { was.stop(); is.stop(); }
  }
  // MetaMask is still the other way on a node that offers the wallet. There its payments get a reference of their own too.
  const m = await serveMember(net, webs.is, { pubkey: MEMBER, page: 8774, api: 8775 });
  try {
    const said = (await walk(m, true)).get("what MetaMask was asked to sign or send")!;
    const [kept] = await m.payments();
    show("a member with the setting on who pays with MetaMask: a reference of its own, not one made from the note, which stays on the node",
      kept.note === "corn" && kept.state === "noted" && said.includes(kept.trade_ref.slice(2)) && !said.includes(keccak256(stringToHex("corn")).slice(2)), kept.trade_ref);
  } finally { m.stop(); }
  // A member linked a BitCorn wallet, and the setting is gone since. The page says not to use that address, so nothing else on it may lead money there.
  const left = await serveMember(net, webs.is, { pubkey: MEMBER, page: 8776, api: 8777, wallet: null });
  try {
    const gone: Address = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
    await left.api.order("rows", { sql: `INSERT INTO member_base_wallet (member_pubkey, wallet_address, registered_at, is_active, kind, chain_id) VALUES ('${MEMBER}', '${gone.toLowerCase()}', ${Date.now()}, 1, 'bitcorn', ${CHAIN_ID}) RETURNING 1` });
    const c = await browser.newContext({ viewport: { width: 390, height: 780 } });
    await c.addInitScript((base) => { (window as any).__API_BASE__ = base; localStorage.setItem("bitcorn_setup_done", "1"); }, left.apiBase);
    await c.route("**/api/subscription/status", (r) => r.fulfill({ headers: { "access-control-allow-origin": left.page }, json: { applicable: false, reason: "no_channel" } }));
    const look = async (name: string) => {
      const p = await c.newPage();
      await p.goto(`${left.page}/stablecoin`);
      await p.locator("[data-wallet-elsewhere]").waitFor();
      await p.waitForTimeout(1500); // whatever is offered is there by then
      await p.screenshot({ path: path.join(ROOT, `.run/off-${name}.png`), fullPage: true });
      const [said, buttons] = [(await p.locator(".stablecoin-page").innerText()).replaceAll(/\s+/g, " "), (await p.locator(".stablecoin-page button").allInnerTexts()).join(" | ")];
      await p.close();
      return { said, offers: /\b(Send|Add USDC|Get paid|Pay again)\b/.test(buttons) || /steps to/.test(said), buttons };
    };
    await net.fork.giveUsdc(gone, 20_000_000n);
    await left.sync();
    const full = await look("with-money");
    await net.fork.giveUsdc(gone, 0n);
    await left.sync();
    const empty = await look("empty");
    await left.api.order("rows", { sql: "UPDATE member_base_wallet SET is_active = 0 RETURNING 1" });
    const none = await look("unlinked");
    show("turned off since, with a BitCorn wallet linked: the balance and the list stay, and nothing offers its address or a next step, also once it is empty", full.said.includes("20.00") && !full.offers && !empty.offers && [full, empty].every((x) => /payments/i.test(x.said)), `${full.buttons} // ${empty.buttons} // ${empty.said.slice(0, 700)}`);
    show("and unlinked: no steps either, and still a way to link another one", !none.offers && none.buttons.includes("Link MetaMask"), none.buttons);
  } finally { left.stop(); }
} catch (err) {
  show("ran to the end", false, String(err).split("\n").slice(0, 6).join(" "));
  for (const c of browser.contexts()) for (const p of c.pages()) console.log(`     ${p.url()} => ${(await p.locator("body").innerText().catch(() => "")).slice(0, 900).replaceAll("\n", " | ")}`);
} finally {
  await browser.close();
  await net.stop();
  rmSync(old, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
