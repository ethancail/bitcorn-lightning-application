// The whole flow in a real Chromium-family browser, with the passkey simulator from its
// developer protocol. The node page is always opened at an address that is not this
// machine's own name: at localhost browsers relax the very rule under test. The names are
// mapped to 127.0.0.1 in this browser only.
//   node checks/chromium.ts [path to the browser] [node page host] [quick]
import { chromium, type CDPSession, type Page } from "playwright-core";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Address, Hex } from "viem";
import { english, generateMnemonic } from "viem/accounts";
import { MAINNET_ON, storeName, USDC, usdcAbi } from "../src/config.ts";
import { PORTS, serveAll, WALLET_HOST } from "../local/serve.ts";

const exe = process.argv[2] ?? `${homedir()}/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome`;
const host = process.argv[3] ?? "umbrel.local";
const quick = process.argv.includes("quick");
const NODE = `http://${host}:${PORTS.node}`;
const WALLET = `https://${WALLET_HOST}:${PORTS.wallet}`;
const SELLER: Address = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
const SHOTS = path.resolve(import.meta.dirname, "../.run/shots");
let failed = 0;
const show = (name: string, ok: boolean, detail: unknown = "") => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : `  [${String(detail).replaceAll("\n", " ")}]`}`); };

/** Set to make the sponsor misbehave. */
let sponsorSays: ((method: string) => void) | null = null;
const app = await serveAll({
  sponsor: (mock) => async (method, params) => {
    // The send still reaches the network when only its answer is lost.
    if (method === "eth_sendUserOperation" && sponsorSays) await mock(method, params);
    sponsorSays?.(method);
    return mock(method, params);
  },
  chain: (copy) => async (method, params) => { if (method === "eth_getLogs") sponsorSays?.(method); return copy(method, params); },
});
const browser = await chromium.launch({
  executablePath: exe,
  args: [`--host-resolver-rules=MAP ${host} 127.0.0.1, MAP attacker.example 127.0.0.1, MAP ${WALLET_HOST} 127.0.0.1`, `--ignore-certificate-errors-spki-list=${app.tls.spki}`],
});
const problems: string[] = [];
const watch = (p: Page) => {
  p.setDefaultTimeout(10_000);
  p.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) problems.push(m.text()); });
  p.on("pageerror", (e) => problems.push(String(e)));
};
async function key(cdp: CDPSession, transport: "internal" | "usb" | "hybrid"): Promise<string> {
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport, hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return authenticatorId;
}
async function simulator(p: Page) {
  const cdp = await p.context().newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  return { cdp, id: await key(cdp, "internal") };
}
/** As a browser does it when it is told to: all that this page's site keeps here. */
const clearData = (p: Page) => p.evaluate((disk) => { localStorage.clear(); return new Promise<void>((ok) => { const r = indexedDB.deleteDatabase(disk); r.onsuccess = r.onerror = r.onblocked = () => ok(); }); }, storeName("bitcorn-wallet"));
const logged = (p: Page, text: string) => p.locator("#log", { hasText: text }).waitFor();
const title = (p: Page, text: string) => p.locator("h1", { hasText: text }).waitFor();
const problem = async (p: Page, text: string) => { const e = p.locator(".problem", { hasText: text }); await e.waitFor(); return e.innerText(); };
const open = async (p: Page, url: string) => { await p.goto(url); await p.locator("body[data-ready='1']").waitFor(); };
const address = async (p: Page) => (await p.locator("#wallet").innerText()).slice(0, 42) as Address;
const holds = (a: Address) => app.fork.client.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [a] });
/** A button that closes its own window: it can be gone before the click has come back. */
const closes = (p: Page, css: string) => Promise.all([p.waitForEvent("close"), p.click(css).catch((err) => { if (!p.isClosed()) throw err; })]);
async function shot(p: Page, name: string) {
  if (quick) return;
  for (const colorScheme of ["light", "dark"] as const) { await p.emulateMedia({ colorScheme }); await p.screenshot({ path: `${SHOTS}/${name}-${colorScheme}.png`, fullPage: true }); }
}
async function reopen(page: Page, id: string, passkeys: any[]) {
  const [w] = await Promise.all([page.waitForEvent("popup"), page.click(id)]);
  watch(w);
  const s = await simulator(w);
  for (const credential of passkeys) await s.cdp.send("WebAuthn.addCredential", { authenticatorId: s.id, credential });
  return { w, ...s };
}
/** `lazy`: as somebody who would rather copy than write. */
async function createWithWords(w: Page, lazy?: () => Promise<void>): Promise<string> {
  await w.locator("#backup-words").waitFor(); // in one tab the browser may still be on its way here, and then it draws nothing
  await shot(w, "01-create");
  await w.click("#backup-words");
  const words = await w.locator("#words li").allInnerTexts();
  await shot(w, "03-words");
  if (lazy) {
    await w.evaluate(() => navigator.clipboard.writeText("something else"));
    await w.locator("#words").selectText();
    await w.keyboard.press("Control+C");
    await w.keyboard.press("Control+A");
    await w.keyboard.press("Control+C");
    await w.click("#words-done");
    // The page may not read the clipboard, and what is pasted says what was on it.
    await w.evaluate(() => { document.body.dataset.pasted = ""; addEventListener("paste", (e) => { document.body.dataset.pasted += `${e.clipboardData!.getData("text")}|`; }, true); });
    await w.focus("#recovery-words");
    await w.keyboard.press("Control+V");
    await w.evaluate((x) => navigator.clipboard.writeText(x), words.join(" "));
    await w.keyboard.press("Control+V");
    const tried = await w.evaluate(() => document.body.dataset.pasted);
    const pasted = await w.locator("#recovery-words").inputValue();
    await shot(w, "04-no-pasting");
    await w.locator("#recovery-words").pressSequentially(words.slice(0, 2).join(" "));
    show("the 12 words can't be copied from the screen, nor pasted into their check; typed they go in", tried === `something else|${words.join(" ")}|` && pasted === "" && (await w.locator("#recovery-words").inputValue()) === words.slice(0, 2).join(" ") && await w.locator("#two-only").isVisible(), `${tried?.split("|")[0]}, ${pasted.length}`);
    await w.evaluate(() => navigator.clipboard.writeText(""));
    await lazy();
  } else await w.click("#words-done");
  await w.fill("#recovery-words", words.join(" "));
  await shot(w, "04-check-words");
  await w.click("#check");
  await shot(w, "05-passkey");
  await w.click("#make-passkey");
  return words.join(" ");
}

try {
  mkdirSync(SHOTS, { recursive: true });
  console.log(`\n${browser.browserType().name()} ${browser.version()}, node page ${NODE}`);
  const context = await browser.newContext({ viewport: { width: 420, height: 800 } });
  const page = await context.newPage();
  watch(page);
  await open(page, NODE);
  const facts = await page.evaluate(() => [isSecureContext, "PublicKeyCredential" in window, typeof crypto.subtle, typeof crypto.getRandomValues].join(" "));
  show("node page is a real plain-HTTP page: no passkeys, no crypto.subtle", facts === "false false undefined function", facts);

  // Make, link, pay
  const [w] = await Promise.all([page.waitForEvent("popup"), page.click("#link")]);
  watch(w);
  const sim = await simulator(w);
  await title(w, "Create your BitCorn wallet");
  await context.grantPermissions(["clipboard-write"], { origin: WALLET });
  const words = await createWithWords(w, () => context.clearPermissions());
  await title(w, "Last step: link your wallet");
  show("the window names the page that asked", (await w.locator("#asker").innerText()).endsWith(NODE));
  await shot(w, "07-link");
  await w.click("#approve");
  await logged(page, "LINKED");
  const me = await address(page);
  show("made with 12 words, on the network, and linked by the app's own check", (await app.fork.client.getCode({ address: me })) !== undefined);

  await app.fork.giveUsdc(me, 50_000_000n);
  let seller = await holds(SELLER);
  await page.click("#pay");
  await title(w, "Approve this payment");
  const figures = (await w.locator("dd").allInnerTexts()).join(" | ");
  await shot(w, "08-pay");
  await w.click("#approve");
  await logged(page, "SENT pay");
  show("paid: the seller got what the window showed, with no ETH in the wallet", (await holds(SELLER)) - seller === 1_496_250n && figures.includes("$1.49 ") === false && figures.endsWith("$1.49") && (await app.fork.client.getBalance({ address: me })) === 0n, figures);
  await shot(w, "09-sent");

  await w.evaluate((kept) => localStorage.removeItem(kept), storeName("bitcorn-wallet"));
  await page.click("#pay");
  await w.click("#find");
  await title(w, "Approve this payment");
  show("this browser forgot the wallet: found again from the passkey", true);

  if (!quick) {
    await page.click("#open");
    await logged(page, "BUSY");
    show("a second request can't replace the payment on screen", (await w.locator("h1").innerText()) === "Approve this payment");

    // The fee moves while the member is reading
    seller = await holds(SELLER);
    await app.fork.setFee(100);
    await w.click("#approve");
    const changed = await problem(w, "fee changed");
    await shot(w, "10-fee-changed");
    const now = (await w.locator("dd").allInnerTexts()).join(" | ");
    show("the fee changed while it was open: nothing sent, and the new figures shown", changed.includes("fee changed") && changed.includes("Nothing was sent.") && now.endsWith("$1.48") && now.includes("$0.02") && (await w.locator(".whom .address").count()) === 1 && (await holds(SELLER)) === seller, now);
    await app.fork.setFee(25);
    const { credentials: creds } = await sim.cdp.send("WebAuthn.getCredentials", { authenticatorId: sim.id });
    await w.click("#cancel");
    await logged(page, "CANCELLED");

    // Cancel closed the window. The simulator lives in one window, so its passkeys are carried to the next.
    const second = await reopen(page, "#send", creds);
    await title(second.w, "Move this money out?");
    await shot(second.w, "11-send");
    seller = await holds(SELLER);
    await second.w.click("#approve");
    await logged(page, "SENT send");
    show("sent straight to an address, with no fee", (await holds(SELLER)) - seller === 1_500_000n);

    // The answer from the network is lost
    seller = await holds(SELLER);
    await page.click("#pay");
    await title(second.w, "Approve this payment");
    await second.w.clock.install();
    sponsorSays = (m) => { if (m === "eth_sendUserOperation" || m === "eth_getLogs") throw new Error("no answer"); };
    await second.w.clock.runFor(1000);
    await second.w.click("#approve");
    await title(second.w, "Sending");
    for (let i = 0; i < 100 && !(await second.w.locator(".problem").count()); i++) { await second.w.clock.runFor(2000); await second.w.waitForTimeout(60); }
    const lost = await problem(second.w, "hasn't answered");
    await shot(second.w, "12-unsure");
    await logged(page, "UNSURE");
    const once = (await holds(SELLER)) - seller;
    sponsorSays = null;
    await second.w.clock.resume();
    await page.click("#pay-again");
    await second.w.locator(".problem", { hasText: "already sent" }).waitFor();
    show("the network's answer was lost: says so, and asking again doesn't pay twice", lost.includes("may have been sent") && once === 1_496_250n && (await holds(SELLER)) - seller === once, lost);

    // The sponsor is down (the trial's vague error)
    sponsorSays = () => { throw new Error("down"); };
    await page.click("#pay");
    const down = await problem(second.w, "didn't answer");
    await shot(second.w, "13-sponsor-down");
    show("the sponsor is down: plain words, nothing sent", down.includes("didn't answer") && down.includes("Nothing was sent.") && !/Error|HTTP/.test(down), down);
    sponsorSays = null;
    await closes(second.w, "#leave");
    await logged(page, "FAILED sponsor_down");

    // Everything lost but the paper
    const third = await reopen(page, "#open", []);
    await clearData(third.w);
    await third.w.click("#recover");
    await shot(third.w, "14-recover");
    await third.w.click("#recover-words");
    await third.w.fill("#recovery-words", words.replace(/^\w+/, "zebraa"));
    await third.w.click("#words-open");
    const typo = await problem(third.w, "recovery word");
    await third.w.fill("#recovery-words", words);
    await shot(third.w, "15-type-words");
    await third.w.click("#words-open");
    await title(third.w, "Set up this device");
    await shot(third.w, "16-replace");
    await third.w.click("#make-passkey");
    await shot(third.w, "16-try-new");
    await third.w.click("#try-passkey");
    await title(third.w, "You're back in");
    await shot(third.w, "17-back-in");
    await third.w.click("#ready");
    await title(third.w, "Your wallet is ready"); // linked already, so that is all
    show("whoever got back in by typing the 12 words has checked them", (await third.w.evaluate(() => localStorage.getItem("bitcorn-wallet-words")))?.includes(`"${me}":"right"`) === true);
    seller = await holds(SELLER);
    await page.click("#pay");
    await third.w.click("#approve");
    await page.waitForFunction(() => document.querySelector("#log")!.textContent!.trim().split("\n").at(-1)!.startsWith("SENT pay"));
    show("passkey and browser gone: the 12 words alone bring it back, and it pays", (await holds(SELLER)) - seller === 1_496_250n && typo.includes("Word 1, “zebraa”"), typo);
    const { credentials: kept } = await third.cdp.send("WebAuthn.getCredentials", { authenticatorId: third.id });
    await closes(third.w, "#close");

    {
      // The node says "opens on this device" to a wallet that opened, and to nothing less.
      const answers = async () => (await page.locator("#log").innerText()).split("\n").filter((x) => x.startsWith("WALLET")).length;
      const before = await answers();
      const gone = await reopen(page, "#open", []);
      await gone.w.click("#find", { timeout: 20_000 });
      await gone.w.locator(".problem:not(:empty)").waitFor({ timeout: 70_000 });
      show("its passkey is gone from this device: the node isn't told that the wallet opens here, and the way back in is on that screen", (await answers()) === before && await gone.w.locator("#recover").isVisible());
      await closes(gone.w, "#cancel");

      // The 12 words, checked on the wallet's own page. And a second wallet doesn't put the first one out of sight.
      const again = await reopen(page, "#link", kept);
      await again.w.click("#other");
      await createWithWords(again.w);
      await title(again.w, "Last step");
      const { credentials: both } = await again.cdp.send("WebAuthn.getCredentials", { authenticatorId: again.id });
      await again.w.close();
      const alone = await context.newPage();
      watch(alone);
      const s = await simulator(alone);
      for (const credential of both.filter((c) => kept.some((x) => x.credentialId === c.credentialId))) await s.cdp.send("WebAuthn.addCredential", { authenticatorId: s.id, credential });
      await alone.goto(WALLET);
      const ofHere = async () => (await alone.locator(".address").first().getAttribute("aria-label")) as Address;
      await alone.locator("#other").waitFor();
      const newest = await ofHere();
      await alone.click("#check-words");
      await alone.fill("#recovery-words", words);
      await alone.click("#words-check");
      await title(alone, "These aren't this wallet's words");
      const named = await ofHere();
      await alone.click("#close");
      await alone.click("#other");
      await alone.click("#find");
      if (await alone.locator("#it-was-me").waitFor({ timeout: 3000 }).then(() => true, () => false)) await alone.click("#it-was-me");
      await alone.locator("#check-words").waitFor();
      const first = await ofHere();
      await alone.click("#check-words");
      await alone.fill("#recovery-words", words);
      await alone.click("#words-check");
      await title(alone, "Your 12 words are right");
      show("two wallets in one browser: the first one can be opened from the newer one's page; and its 12 words are right for it, and wrong for the other", newest !== me && first === me && named === me, `${newest}, then ${first}`);
      await alone.close();

      // Linked, with money in it, and our Base node doesn't show it for a while.
      const seenBy = async (bytes: Hex) => app.fork.client.request({ method: "anvil_setCode" as never, params: [me, bytes] as never });
      const bytes = (await app.fork.client.getCode({ address: me }))!;
      await page.evaluate((address) => localStorage.setItem("node", JSON.stringify({ address, linked: true })), me);
      await open(page, NODE);
      await seenBy("0x");
      const hidden = await reopen(page, "#pay", kept);
      if (await hidden.w.locator("#find").waitFor({ timeout: 3000 }).then(() => true, () => false)) await hidden.w.click("#find");
      const calm = await problem(hidden.w, "can't see your wallet");
      await shot(hidden.w, "23-not-shown");
      await seenBy(bytes);
      await hidden.w.locator("#retry, #find").first().click();
      if (await hidden.w.locator("#it-was-me").waitFor({ timeout: 3000 }).then(() => true, () => false)) await hidden.w.click("#it-was-me");
      await title(hidden.w, "Approve this payment");
      show("the linked wallet isn't on the network for a while: nobody is told to make a new one, and Try again goes on once it is", !/new one|finished/.test(calm), calm);
      await closes(hidden.w, "#cancel");

      // The same on the wallet's own page, which the window sends people to for their words: in this browser, and on a new phone, where nobody can know it.
      await seenBy("0x");
      const newPhone = await browser.newContext({ viewport: { width: 420, height: 800 } });
      const told: string[] = [];
      for (const where of [context, newPhone]) {
        const own = await where.newPage();
        watch(own);
        const s = await simulator(own);
        for (const credential of kept) await s.cdp.send("WebAuthn.addCredential", { authenticatorId: s.id, credential });
        await own.goto(WALLET);
        /** Why it said no, by the code it logs. */
        const no = async (css: string) => { const [line] = await Promise.all([own.waitForEvent("console", (m) => m.text().startsWith("[wallet] ")), own.click(css)]); return line.text().split(" ")[1]; };
        const which = where === context ? "remembered" : "new";
        told.push(await no("#find"));
        await shot(own, `23-own-page-${which}-passkey`);
        await own.click("#recover");
        await own.click("#recover-words");
        await own.fill("#recovery-words", generateMnemonic(english));
        told.push(await no("#words-open"));
        await own.fill("#recovery-words", words);
        told.push(await no("#words-open"));
        await shot(own, `23-own-page-${which}-words`);
        if (where === newPhone) {
          await seenBy(bytes);
          await own.click("#words-open");
          await title(own, "Set up this device");
        }
        await own.close();
      }
      await newPhone.close();
      show("on the wallet's own page too: where this browser remembers the wallet, its own passkey and words aren't called wrong, and other words are; and on a new phone the same words go on once the network shows it",
        told.join() === "wallet_not_shown,words_unknown,wallet_not_shown,wallet_unfinished,words_unknown,words_unknown", told.join(", "));

      // A new phone or computer: this browser knows nothing, and the old phone, by its QR code, or a security key opens the wallet.
      for (const transport of ["hybrid", "usb"] as const) {
        const fresh = await browser.newContext({ viewport: { width: 420, height: 800 } });
        const node = await fresh.newPage();
        watch(node);
        await open(node, NODE);
        await node.evaluate((address) => localStorage.setItem("node", JSON.stringify({ address, linked: true })), me);
        await open(node, NODE);
        const [w] = await Promise.all([node.waitForEvent("popup"), node.click("#open")]);
        watch(w);
        const cdp = await fresh.newCDPSession(w);
        await cdp.send("WebAuthn.enable");
        const old = await key(cdp, transport);
        await cdp.send("WebAuthn.addCredential", { authenticatorId: old, credential: kept[0] });
        const at = (id: string, enabled: boolean) => cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: id, enabled });
        await w.click("#find");
        await title(w, "Opened with your other device or key");
        await shot(w, `24-opened-by-${transport}`);
        const heard = await node.locator("#log").innerText();
        if (transport === "usb") {
          await closes(w, "#close");
          await logged(node, "CANCELLED");
          show("a security key opened it: that is said as the way in it is, and the node isn't told that it opens on this device", heard === "" && !(await node.locator("#log").innerText()).includes("WALLET"), heard);
        } else {
          await w.click("#set-up-here");
          await title(w, "Set up this device");
          const own = await key(cdp, "internal");
          await at(old, false);
          await w.click("#make-passkey");
          await w.click("#try-passkey");
          await title(w, "Now approve it");
          await at(own, false);
          await at(old, true);
          await w.click("#approve");
          await title(w, "You're back in");
          await w.click("#ready");
          await title(w, "Your wallet is ready");
          await logged(node, `WALLET ${me}`);
          show("the old phone opened it for a new one: the node isn't told that it opens here, until this device is set up and has unlocked it", heard === "", heard);
        }
        await fresh.close();
      }
    }

    // A page on a public address
    const stranger = await context.newPage();
    watch(stranger);
    await open(stranger, `http://attacker.example:${PORTS.node}`);
    const [other] = await Promise.all([stranger.waitForEvent("popup"), stranger.click("#link")]);
    await other.waitForTimeout(1500);
    const heard = `${await other.locator("#asker").innerText()}${await stranger.locator("#log").innerText()}`;
    show("a page on a public address gets no answer", heard === "" && (await other.locator("h1").innerText()) === "Waiting for your node", heard);
    await other.close();
    await stranger.close();

    // A phone: one tab, and a second device on top of the words
    const phone = await browser.newContext({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true });
    const tab = await phone.newPage();
    watch(tab);
    const first = await simulator(tab);
    await open(tab, NODE);
    await tab.click("#link");
    await createWithWords(tab);
    await tab.click("#approve");
    await logged(tab, "LINKED");
    const two = await address(tab);
    await app.fork.giveUsdc(two, 20_000_000n);
    const own = await phone.newPage();
    watch(own);
    const ownSim = await simulator(own);
    const [daily] = (await first.cdp.send("WebAuthn.getCredentials", { authenticatorId: first.id })).credentials;
    await ownSim.cdp.send("WebAuthn.addCredential", { authenticatorId: ownSim.id, credential: daily });
    await own.goto(WALLET);
    await own.locator("#add-device").waitFor();
    await shot(own, "18-own-page");
    await own.click("#add-device");
    await shot(own, "18-one-more-device");
    const extra = await key(ownSim.cdp, "usb");
    await own.click("#make-second");
    await title(own, "Try it once");
    await shot(own, "18-try-it");
    await own.click("#try-passkey");
    await title(own, "Now approve it");
    // The second device goes in a drawer: a simulated key otherwise answers every request by itself.
    await ownSim.cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: extra, enabled: false });
    await shot(own, "18-approve-it");
    await own.click("#approve");
    await title(own, "Your other device opens this wallet now");
    await shot(own, "18-added");
    const opens = await own.locator("main").innerText();
    show("a second device on top, from the wallet's own page with no ticket, by the real server and contracts: the 12 words are still on", opens.includes("2 passkeys and your 12 words"), opens);
    const [onTop] = (await ownSim.cdp.send("WebAuthn.getCredentials", { authenticatorId: extra })).credentials;
    await own.close();
    await tab.click("#pay");
    if (await tab.locator("#it-was-me").waitFor({ timeout: 3000 }).then(() => true, () => false)) await tab.click("#it-was-me");
    await tab.click("#approve");
    await logged(tab, "SENT pay");
    show("a phone, all in one tab: made, linked, and it pays with the second device on it too", (await holds(two)) === 18_500_000n);
    const usb = await key(first.cdp, "usb");
    const touch = (enabled: boolean) => first.cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: usb, enabled });
    await touch(false);
    await first.cdp.send("WebAuthn.addCredential", { authenticatorId: usb, credential: onTop });

    // Back button with no answer, then the next one is a window
    await tab.click("#pay");
    await title(tab, "Approve this payment");
    await tab.goBack();
    await logged(tab, "SILENCE after pay, and it may have been sent");
    const [fallback] = await Promise.all([tab.waitForEvent("popup"), tab.click("#open")]);
    show("came back with no answer: the next try opens a window instead", fallback.url().startsWith(WALLET));
    await fallback.close();

    // No node at all: the member goes straight to the wallet's address, with only the second device left
    await first.cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: first.id });
    await touch(true);
    await tab.goto(WALLET);
    await tab.locator("main button").first().waitFor(); // while it starts it can still put back what it has just read
    await clearData(tab);
    await tab.reload();
    await title(tab, "Your BitCorn wallet");
    await shot(tab, "19-home");
    await tab.click("#recover");
    await tab.click("#recover-device");
    await title(tab, "Set up this device");
    const fresh = await key(first.cdp, "internal");
    await touch(false);
    await tab.click("#make-passkey");
    await tab.click("#try-passkey");
    await title(tab, "Now approve it");
    await shot(tab, "20-approve-new");
    const hold = (enabled: boolean) => first.cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: fresh, enabled });
    await hold(false);
    await touch(true);
    await tab.click("#approve");
    await title(tab, "You're back in");
    await touch(false);
    await hold(true);
    await tab.click("#ready");
    await tab.locator("#send-out").waitFor();
    await shot(tab, "21-balance");
    await tab.click("#send-out");
    await tab.fill("#send-to", SELLER);
    await tab.click("#all");
    await shot(tab, "22-send-out");
    await tab.click("#review");
    await tab.click("#approve");
    await title(tab, "Sent");
    show("no node at all: the second device brings the wallet back and sends all of it out", (await holds(two)) === 0n);

    // The page that asked must be known
    await tab.goto("about:blank");
    await tab.goto(`${WALLET}/#ask=e30`); // the address bar is never read
    // A key that checks nobody: no PIN, no face, no fingerprint.
    const bare = await browser.newContext();
    const bareTab = await bare.newPage();
    watch(bareTab);
    const bareCdp = await bare.newCDPSession(bareTab);
    await bareCdp.send("WebAuthn.enable");
    await bareCdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: false, automaticPresenceSimulation: true } });
    await bareTab.addInitScript(() => { window.open = () => null; });
    await open(bareTab, NODE);
    await bareTab.click("#link");
    await createWithWords(bareTab);
    await bareTab.waitForTimeout(2500);
    show("a security key with no PIN set is not accepted", (await bareTab.locator("h1").innerText()) === "Set up your face, fingerprint or PIN");

    // The other network: the main one with the switch off, the test one with it on
    await bareTab.route("**/rpc", (r) => r.fulfill({ json: { jsonrpc: "2.0", id: 1, result: MAINNET_ON ? "0x14a34" : "0x2105" } }));
    await bareTab.goto(WALLET);
    const mainnet = await problem(bareTab, "wrong network");
    await bareTab.click("#retry");
    show("on the other network's chain the window won't open, however often it is asked", (await problem(bareTab, "wrong network")) === mainnet && (await bareTab.locator("main button").count()) === 1, mainnet);
    await bare.close();

    show("same tab with no page to vouch for it: just the member's own wallet screen", (await tab.locator("#asker").innerText()) === "");
  }
} catch (err) {
  show("ran to the end", false, String(err).split("\n").slice(0, 4).join(" "));
  for (const c of browser.contexts()) for (const p of c.pages()) console.log(p.url(), "=>", (await p.locator("body").innerText().catch(() => "")).slice(0, 600));
  console.log(app.worker.logs.join("").slice(-1200));
} finally {
  await browser.close();
  await app.stop();
}
show("no errors or policy violations in any console", problems.length === 0, [...new Set(problems)].slice(0, 5).join(" ;; "));
console.log(failed ? `${failed} FAILED` : "all ok");
process.exit(failed ? 1 : 0);
