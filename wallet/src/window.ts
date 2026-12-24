// The wallet window: which screen, in which order.
import { bytesToHex, createPublicClient, getAddress, http, isAddressEqual, pad, type Address, type Hex, type LocalAccount } from "viem";
import { english, generateMnemonic, generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { toWebAuthnAccount, type WebAuthnAccount } from "viem/account-abstraction";
import {
  assertReady, checked, countKeys, createPasskey, isWhole, openWithPasskey, openWithWords, prepare, readOwners, settle, sign, signLink, submit, toRemove,
  type Client, type Wallet,
} from "./account.ts";
import { assertChain, MAINNET_ON, NETWORK } from "./config.ts";
import { cameBackEmpty, checkAsker, createChannel, fromTab, type Answer, type Request } from "./conversation.ts";
import { asFailure, Failure } from "./failure.ts";
import {
  afterSending, approve, assertPossible, claimRef, figures, findSent, formatUsdc, noteEnd, parseAmount, parseRecipient, readBalance, readQuote, type MoneyAction, type SentRecord,
} from "./money.ts";
import { describeLink, Refused, walletAddress, type Action, type KeyOnWallet } from "./policy.ts";
import type { Sent, WireOperation } from "./protocol.ts";
import { server } from "./server.ts";
import { address, amounts, busy, button, el, hint, input, labelled, p, problem, report, show } from "./ui.ts";
import { T } from "./words.ts";

const client = createPublicClient({ chain: NETWORK.chain, transport: http(`${location.origin}/rpc`, { retryCount: 1, timeout: 20_000 }) }) as Client;

// ── Who we are talking to ──────────────────────────────────────────────────
interface Asker {
  /** null: nobody. The member opened the wallet themselves. */
  page: string | null;
  /** Tell the node page. In the same tab this also takes the member back to it. */
  answer(a: Answer): void;
  /** In a window, news can go back while the member reads. In the same tab it can't. */
  live: boolean;
}
/** End a request: the last screen, and the way back to the node page. */
function finish(asker: Asker, answer: Answer, title: string, ...children: (Node | false)[]): void {
  if (asker.live) asker.answer(answer);
  show(title, ...children, button("close", leaveLabel(asker), () => (asker.live ? window.close() : asker.answer(answer))));
}
/** Give the request up: the answer goes back, and a window closes. */
function leave(asker: Asker, answer: Answer): void {
  asker.answer(answer);
  if (asker.live) window.close();
}
const leaveLabel = (asker: Asker) => (asker.live ? T.close : asker.page ? T.back : T.sentHome);
const cancel = (asker: Asker) => button("cancel", T.cancel, () => leave(asker, { type: "cancelled" }), { look: "quiet" });

// ── The wallet this browser remembers: its address and public key, no secret ─
const STORE = "bitcorn-wallet";
function remember(w: Wallet): void {
  if (w.signer.type !== "webAuthn") return;
  localStorage.setItem(STORE, JSON.stringify({ address: w.address, id: w.signer.id, publicKey: w.signer.publicKey, ownerIndex: w.ownerIndex, way: w.way }));
}
function remembered(): Wallet | null {
  try {
    const s = JSON.parse(localStorage.getItem(STORE)!) as { address: Address; id: string; publicKey: Hex; ownerIndex: number; way: Wallet["way"] };
    return { address: getAddress(s.address), ownerIndex: s.ownerIndex, way: s.way, signer: checked(toWebAuthnAccount({ credential: s })) };
  } catch {
    return null; // nothing kept, or not readable: the passkey finds the wallet again
  }
}

// ── Getting to a wallet ────────────────────────────────────────────────────
type Then = (w: Wallet) => Promise<void> | void;

/** The wallet for this request. `wanted` is the one linked to the node, when there is one. */
async function withWallet(asker: Asker, wanted: Address | undefined, then: Then): Promise<void> {
  busy(T.homeTitle);
  const known = await stillOurs();
  if (known && wanted && isAddressEqual(known.address, wanted)) return then(known);
  if (known && !wanted && asker.page) return offerKnown(asker, known, then);
  chooser(asker, wanted, then);
}

/** The remembered wallet, unless it can't be used from here any more (its passkey was replaced since, on another device): then this browser forgets it and the member picks again. */
async function stillOurs(): Promise<Wallet | null> {
  const known = remembered();
  if (!known) return null;
  try {
    await assertReady(client, known);
    return known;
  } catch (err) {
    const { code } = asFailure(err);
    if (code !== "passkey_unknown" && code !== "wallet_unfinished" && code !== "recovery_missing") throw err;
    localStorage.removeItem(STORE);
    return null;
  }
}

function offerKnown(asker: Asker, known: Wallet, then: Then): void {
  show(T.useTitle, p(T.useText), labelled(T.address, address(known.address)),
    button("use", T.useButton, () => then(known), { slow: true }),
    button("other", T.useOther, () => chooser(asker, undefined, then), { look: "plain" }), cancel(asker));
}

function chooser(asker: Asker, wanted: Address | undefined, then: Then): void {
  const right = (w: Wallet) => { if (wanted && !isAddressEqual(w.address, wanted)) throw new Failure("wrong_wallet"); return w; };
  const arrive: Then = async (w) => {
    await assertReady(client, right(w));
    remember(w);
    await then(w);
  };
  const open = (label: string, look: "main" | "plain") => button("find", label, async () => arrive(await openWithPasskey(client)), { look });
  const lost = button("recover", T.lostPasskey, () => recover(asker, () => chooser(asker, wanted, then), right, arrive), { look: "plain" });
  // Only a node can ask for a new wallet, and only when it has none linked.
  if (asker.page && !wanted) {
    show(T.createTitle, p(T.create1), p(T.create2), button("create", T.createButton, () => chooseBackup(asker, arrive)), hint(T.createHint),
      open(T.haveOne, "plain"), lost, cancel(asker));
  } else {
    show(asker.page ? T.openTitle : T.homeTitle, p(asker.page ? T.openText : T.homeIntro), open(T.openButton, "main"), lost, asker.page !== null && cancel(asker));
  }
}

// ── Making one: the way back in comes first ────────────────────────────────
function chooseBackup(asker: Asker, then: Then): void {
  show(T.chooseTitle, p(T.choose),
    button("backup-words", T.chooseWords, () => showWords(asker, generateMnemonic(english), then)), hint(T.chooseWordsText),
    button("backup-device", T.chooseDevice, () => firstOfTwo(asker, then), { look: "plain" }), hint(T.chooseDeviceText), hint(T.chooseDeviceLimit), cancel(asker));
}

function showWords(asker: Asker, words: string, then: Then): void {
  show(T.wordsTitle, p(T.words1), el("ol", { id: "words", class: "words" }, ...words.split(" ").map((w) => el("li", {}, w))), hint(T.words2),
    button("words-done", T.wordsDone, () => checkWords(asker, words, then)), cancel(asker));
}

function checkWords(asker: Asker, words: string, then: Then): void {
  const list = words.split(" ");
  const [a, b] = crypto.getRandomValues(new Uint8Array(2));
  const first = a % 6; // one from each half
  const second = 6 + (b % 6);
  const one = input("word-a", T.checkWord(first + 1));
  const two = input("word-b", T.checkWord(second + 1));
  const right = (typed: string, n: number) => typed.trim().toLowerCase() === list[n];
  show(T.checkTitle, one.row, two.row,
    button("check", T.next, () => {
      if (!right(one.field.value, first) || !right(two.field.value, second)) throw new Failure("wrong_word");
      const starter = mnemonicToAccount(words);
      const at = walletAddress(starter.address);
      show(T.passkeyTitle, p(T.passkey), button("make-passkey", T.passkeyButton, async () => {
        const passkey = await createPasskey(nameFor(at), at, "words");
        await setUp({ asker, starter, passkey, backup: null, then });
      }), cancel(asker));
    }),
    button("again", T.showWords, () => showWords(asker, words, then), { look: "plain" }), cancel(asker));
}

function firstOfTwo(asker: Asker, then: Then): void {
  // The wallet starts from a key that lives only in this moment, and is thrown away in the same step that adds the two passkeys.
  const starter = privateKeyToAccount(generatePrivateKey());
  const at = walletAddress(starter.address);
  show(T.passkeyTitle, p(T.passkey), button("make-passkey", T.passkeyButton, async () => {
    const passkey = await createPasskey(nameFor(at), at, "device");
    show(T.secondTitle, p(T.second), button("make-second", T.secondButton, async () => {
      const backup = await createPasskey(nameFor(at, "backup"), at, "device", [passkey.id], true);
      await setUp({ asker, starter, passkey, backup, then });
    }), cancel(asker));
  }), cancel(asker));
}

const nameFor = (at: Address, what = "wallet") => `BitCorn ${what}${MAINNET_ON ? "" : " (test)"} ${at.slice(0, 6)}…${at.slice(-4)}`;

interface SetUp { asker: Asker; starter: LocalAccount; passkey: WebAuthnAccount; backup: WebAuthnAccount | null; then: Then }

/** Put the wallet on the network, with its recovery, before anyone can use it. Safe to repeat: it looks at what is there first. */
async function setUp(s: SetUp): Promise<void> {
  busy(T.settingUp, T.settingUpText);
  const { starter, passkey, backup } = s;
  const way = backup ? "device" : "words";
  const starting: Wallet = { address: walletAddress(starter.address), signer: starter, ownerIndex: 0, way };
  try {
    let there = await readOwners(client, starting.address);
    const has = (o: Hex) => there?.some((x) => x.owner.toLowerCase() === o.toLowerCase());
    if (!has(passkey.publicKey)) {
      // The recovery words sign their own wallet into being, so we know they work. A first try that failed on the network
      // can leave the wallet there with only its starting key: then every key goes on, and off, in one step again.
      const keys = { starter: starter.address, passkey: passkey.publicKey };
      await run(starting, !there ? { kind: "create", ...keys, backup: backup?.publicKey ?? null }
        : backup ? { kind: "finish", ...keys, backup: backup.publicKey } : { kind: "recover", passkey: passkey.publicKey, removed: [] });
      there = await readOwners(client, starting.address);
    }
    const mine = there?.find((x) => x.owner.toLowerCase() === passkey.publicKey.toLowerCase());
    // Not until the chain shows all of it: every key that should be on, and the starting key off when it was only that.
    if (!mine || !has(backup ? backup.publicKey : pad(starter.address)) || !isWhole(there!, starting.address, way)) throw new Failure("setup_unsure");
    const wallet: Wallet = { address: starting.address, signer: passkey, ownerIndex: Number(mine.index), way };
    remember(wallet);
    show(T.readyTitle, p(backup ? T.readyDevice : T.readyWords), labelled(T.address, address(wallet.address)),
      button("ready", T.next, () => s.then(wallet)));
  } catch (err) {
    const f = asFailure(err);
    report(f);
    show(T.settingUp, problem(f.code), button("retry", T.again, () => setUp(s)), cancel(s.asker));
  }
}

/** One setup or recovery operation, signed and waited for. */
async function run(wallet: Wallet, action: Action): Promise<void> {
  const prepared = await prepare(client, server, wallet, action);
  const { op, sent } = await sign(client, prepared);
  await send(op, sent);
}
async function send(op: WireOperation, sent: Sent): Promise<void> {
  try {
    await submit(server, op, sent);
  } catch (err) {
    const f = afterSending(err);
    throw new Failure(f.code === "unsure" ? "setup_unsure" : f.code === "reverted" || f.code === "never_ran" ? "setup_failed" : f.code, { cause: err });
  }
}

// ── Getting back in ────────────────────────────────────────────────────────
/** `right` refuses a wallet other than the one asked for, before anything on it is changed. */
function recover(asker: Asker, goBack: () => void, right: (w: Wallet) => Wallet, then: Then): void {
  const back = button("recover-back", T.cancel, goBack, { look: "quiet" });
  show(T.recoverTitle, p(T.recover),
    button("recover-words", T.recoverWords, () => {
      const field = el("textarea", { id: "recovery-words", rows: "3", autocomplete: "off", autocapitalize: "none", autocorrect: "off", spellcheck: "false" });
      show(T.typeTitle, el("div", { class: "field" }, el("label", { for: "recovery-words" }, T.type), field),
        button("words-open", T.next, async () => {
          const opened = right(await openWithWords(client, field.value));
          field.value = "";
          await replacePasskey(asker, opened, then);
        }), back);
    }),
    button("recover-device", T.recoverDevice, async () => replacePasskey(asker, right(await openWithPasskey(client)), then), { look: "plain" }), back);
}

/**
 * A new passkey on, and every other one off, in one step. The key the member still has, words or passkey, approves it.
 * What is said afterwards comes from the chain, not from what was asked for.
 */
async function replacePasskey(asker: Asker, by: Wallet, then: Then): Promise<void> {
  const byPasskey = by.signer.type === "webAuthn";
  const before = toRemove((await readOwners(client, by.address)) ?? [], by);
  const stay = by.way === "words" ? T.stayWithWords : T.stay;
  show(T.replaceTitle, p(!byPasskey ? T.replaceAll : before.length ? T.replaceOthers(stay) : T.replaceNone), button("make-passkey", T.passkeyButton, async () => {
    await turnOn(await createPasskey(nameFor(by.address), by.address, by.way, by.signer.type === "webAuthn" ? [by.signer.id] : []));
  }), cancel(asker));

  async function turnOn(passkey: WebAuthnAccount): Promise<void> {
    busy(T.recovering);
    try {
      const owners = (await readOwners(client, by.address)) ?? [];
      if (owners.some((o) => is(passkey, o))) return await done(passkey);
      const removed = toRemove(owners, by);
      const prepared = await prepare(client, server, by, { kind: "recover", passkey: passkey.publicKey, removed });
      const go = async () => {
        const { op, sent } = await sign(client, prepared);
        busy(T.recovering);
        await send(op, sent);
        await done(passkey);
      };
      if (!byPasskey) return await go();
      show(T.approveOldTitle, p(removed.length ? T.approveOldOthers : T.approveOldNone),
        button("approve", T.approveOldButton, go, { slow: true, onFailure: (f) => failed(f, passkey) }), cancel(asker));
    } catch (err) {
      failed(asFailure(err), passkey);
    }
  }
  const is = (passkey: WebAuthnAccount, o: { owner: Hex }) => o.owner.toLowerCase() === passkey.publicKey.toLowerCase();
  function failed(f: Failure, passkey: WebAuthnAccount): boolean {
    report(f);
    // A key that came on while this was running: start over, and take that one off too.
    const again = f.code === "keys_left" ? () => replacePasskey(asker, by, then) : () => turnOn(passkey);
    show(T.recovering, problem(f.code), button("retry", T.again, again), cancel(asker));
    return true;
  }
  async function done(passkey: WebAuthnAccount): Promise<void> {
    const owners = (await readOwners(client, by.address)) ?? [];
    const mine = owners.find((o) => is(passkey, o));
    if (!mine) throw new Failure("setup_unsure");
    if (toRemove(owners, by).some((o) => !is(passkey, o))) throw new Failure("keys_left");
    const wallet: Wallet = { address: by.address, signer: passkey, ownerIndex: Number(mine.index), way: by.way };
    remember(wallet);
    show(T.recoveredTitle, p(T.recovered(countKeys(before, by.address).passkeys)), keysOf(owners, wallet), button("ready", T.next, () => then(wallet)));
  }
}

/** How many keys open this wallet, in plain words, so one the member doesn't know of can be noticed. */
function keysOf(owners: KeyOnWallet[], wallet: Wallet): HTMLElement {
  const { passkeys, starter, other } = countKeys(owners, wallet.address);
  return labelled(T.keysLabel, T.keys(passkeys, starter, other));
}

// ── Linking ────────────────────────────────────────────────────────────────
async function link(asker: Asker, wallet: Wallet, message: string): Promise<void> {
  let d;
  try {
    d = describeLink(message, wallet.address, asker.page!);
  } catch (err) {
    throw new Failure(err instanceof Refused && err.message === "expired" ? "link_expired" : "link_refused", { cause: err });
  }
  await assertReady(client, wallet);
  show(T.linkTitle, p(T.link), labelled(T.linkNode, el("div", { class: "id" }, d.member)), labelled(T.linkPage, d.page), labelled(T.linkWallet, address(wallet.address)),
    button("approve", T.linkButton, async () => {
      const signature = await signLink(client, wallet, message);
      const answer: Answer = { type: "linked", message, signature };
      if (asker.live) finish(asker, answer, T.linkedTitle, p(T.linked));
      else asker.answer(answer);
    }, { slow: true }), hint(T.unlockHint), cancel(asker));
}

// ── Paying and sending ─────────────────────────────────────────────────────
/** Coinbase's yes lasts two minutes. This leaves half a minute of it to unlock and send. */
const TOO_LONG_MS = 90 * 1000;

async function money(asker: Asker, wallet: Wallet, wanted: MoneyAction): Promise<void> {
  const ref = wanted.kind === "pay" ? wanted.tradeRef : null;
  const again = () => money(asker, wallet, wanted);
  const stop = (f: Failure, label: string = T.again) => {
    report(f);
    show(wanted.kind === "pay" ? T.payTitle : T.sendTitle, problem(f.code), button("retry", label, again),
      button("leave", leaveLabel(asker), () => leave(asker, { type: "failed", code: f.code }), { look: "quiet" }));
  };
  busy(T.gettingReady);
  try {
    const before = ref && findSent(localStorage, ref);
    if (before) return await sentBefore(asker, before);
    await assertReady(client, wallet);
    await assertPossible(client, wallet.address, wanted);
    const prepared = await prepare(client, server, wallet, wanted);
    // From here on, only what the operation itself says.
    const action = prepared.action as MoneyAction;
    const quote = await readQuote(client, action);
    const f = figures(action, quote);
    const pay = action.kind === "pay";

    let out: Sent | null = null;
    const tooLong = setTimeout(() => stop(new Failure("open_too_long"), T.showAgain), TOO_LONG_MS);
    show(pay ? T.payTitle : T.sendTitle,
      amounts([T.leaves, f.leaves], [T.receives, f.receives], ...(pay ? [[T.fee(f.rate), f.fee] as [string, string]] : [])),
      labelled(T.to, address(f.to)), p(pay ? T.payFinal : T.sendFinal),
      button("approve", pay ? T.approve : T.approveSend, async () => {
        clearTimeout(tooLong);
        const { txHash, userOpHash } = await approve(quote, prepared, {
          quote: () => readQuote(client, action),
          sign: (x) => sign(client, x),
          async sending(sent) {
            // Another tab may have sent the same payment while this one was open.
            if (ref && !(await claimRef(localStorage, ref, sent))) throw new Failure("already_unsure");
            out = sent;
            if (asker.live) asker.answer({ type: "sending", userOpHash: sent.hash });
            busy(T.sending, T.sendingText);
          },
          submit: (op, sent) => submit(server, op, sent),
        });
        if (ref) await noteEnd(localStorage, userOpHash, txHash);
        const answer: Answer = { type: "sent", txHash, userOpHash };
        if (asker.live || !asker.page) finish(asker, answer, T.sentTitle, p(T.sent(f.leaves)));
        else asker.answer(answer);
      }, {
        slow: true,
        onFailure(raw) {
          if (!out) {
            if (raw.code === "already_unsure") { void again(); return true; } // says what became of the other one
            // Not out yet. A cancelled unlock can be tried again right here, but the figures can't go stale unseen.
            stop(raw, raw.code === "fee_changed" ? T.newFigures : T.again);
            return true;
          }
          const after = afterSending(raw);
          if (after.code === "unsure") return finish(asker, { type: "unsure", userOpHash: out.hash }, T.unsureTitle, problem("unsure")), true;
          if (ref) void noteEnd(localStorage, out.hash, null);
          return finish(asker, { type: "failed", code: after.code }, pay ? T.payTitle : T.sendTitle, problem(after.code)), true;
        },
      }), hint(T.unlockHint), cancel(asker));
    document.querySelector("#cancel")!.addEventListener("click", () => clearTimeout(tooLong));
  } catch (err) {
    stop(asFailure(err));
  }
}

/** The node page asks for a payment that already left from here: say so, and never send it twice. */
async function sentBefore(asker: Asker, before: SentRecord): Promise<void> {
  const { hash } = before;
  try {
    const txHash = before.txHash ?? (await settle(server, before, 5000));
    if (!before.txHash) await noteEnd(localStorage, hash, txHash);
    finish(asker, { type: "sent", txHash, userOpHash: hash }, T.sentTitle, problem("already_sent"));
  } catch (err) {
    const { code } = asFailure(err);
    if (code === "reverted" || code === "never_ran") {
      await noteEnd(localStorage, hash, null);
      throw err;
    }
    finish(asker, { type: "unsure", userOpHash: hash }, T.unsureTitle, problem("already_unsure"));
  }
}

// ── On its own: the member's way out, with no node ─────────────────────────
const nobody: Asker = { page: null, live: false, answer: () => void home() };

function home(): void {
  withWallet(nobody, remembered()?.address, balance).catch((err) => show(T.homeTitle, problem(asFailure(err).code), button("retry", T.again, home)));
}

async function balance(wallet: Wallet): Promise<void> {
  busy(T.homeTitle);
  try {
    const [has, owners] = await Promise.all([readBalance(client, wallet.address), readOwners(client, wallet.address)]);
    const copied = el("p", { class: "hint", role: "status" });
    show(T.homeTitle, amounts([T.balance, formatUsdc(has)]), labelled(T.address, address(wallet.address)),
      button("copy", T.copy, async () => { await navigator.clipboard.writeText(wallet.address); copied.textContent = T.copied; }, { look: "plain" }), copied,
      keysOf(owners ?? [], wallet), hint(T.keysHint),
      button("send-out", T.sendOut, () => sendForm(wallet, has)),
      button("recover", T.lostPasskey, () => recover(nobody, home, (w) => w, balance), { look: "quiet" }));
  } catch (err) {
    show(T.homeTitle, problem(asFailure(err).code), button("retry", T.again, () => balance(wallet)));
  }
}

function sendForm(wallet: Wallet, has: bigint): void {
  const to = input("send-to", T.sendWhere);
  const amount = input("send-amount", T.amount, { inputmode: "decimal" });
  show(T.sendOut, to.row, hint(T.sendHint), amount.row,
    button("all", T.all, () => { amount.field.value = formatUsdc(has); }, { look: "plain" }),
    button("review", T.review, () => money(nobody, wallet, { kind: "send", recipient: parseRecipient(to.field.value), amount: parseAmount(amount.field.value) })),
    button("cancel", T.cancel, home, { look: "quiet" }));
}

// ── Start ──────────────────────────────────────────────────────────────────
async function handle(request: Request, asker: Asker): Promise<void> {
  try {
    await withWallet(asker, request.address, async (w) => {
      if (request.type === "open") {
        if (asker.live) return finish(asker, { type: "wallet", address: w.address }, T.readyTitle, labelled(T.address, address(w.address)));
        return asker.answer({ type: "wallet", address: w.address });
      }
      if (request.type === "link") return link(asker, w, request.message);
      const { recipient, amount } = request;
      return money(asker, w, request.type === "pay"
        ? { kind: "pay", recipient, amount: BigInt(amount), tradeRef: request.tradeRef }
        : { kind: "send", recipient, amount: BigInt(amount) });
    });
  } catch (err) {
    const f = asFailure(err);
    report(f);
    show(T.homeTitle, problem(f.code), button("leave", leaveLabel(asker), () => leave(asker, { type: "failed", code: f.code })));
  }
}

/** Go to the page that is said to have asked, and wait there for its word. Nothing it asked for is on screen until then. */
function askFirst(url: string): void {
  show(T.checkingTitle, p(T.checking));
  location.replace(url);
  // Still here: the page is slow, or gone. If it does answer later, the tab still goes there.
  setTimeout(() => notConfirmed("page_silent", url), 10_000);
}
function notConfirmed(code: "page_silent" | "page_unknown", url?: string): void {
  show(T.checkingTitle, problem(code), url !== undefined && button("retry", T.again, () => askFirst(url)), button("open-here", T.openHere, () => {
    window.stop(); // a late answer must not take the tab away from someone who is sending money
    cameBackEmpty(sessionStorage);
    home();
  }, { look: "quiet" }));
}

function named(page: string): void {
  document.querySelector("#asker")!.textContent = T.asked(page);
}

try {
  if (!window.isSecureContext || !window.PublicKeyCredential) throw new Failure("no_passkeys_here");
  document.querySelector("#test-banner")!.textContent = MAINNET_ON ? "" : T.testBanner;
  const chainId = await client.getChainId();
  try { assertChain(chainId); } catch (err) { throw new Failure("wrong_network", { cause: err }); }

  const tab = fromTab(location.hash, document.referrer);
  if (location.hash) history.replaceState(null, "", location.pathname);
  const asked = tab && checkAsker(tab, sessionStorage, () => bytesToHex(crypto.getRandomValues(new Uint8Array(16))));
  if (asked && asked !== "confirmed") {
    askFirst(asked.ask);
  } else if (tab && !asked) {
    notConfirmed("page_unknown");
  } else if (tab) {
    named(tab.origin);
    void handle(tab.request, { page: tab.origin, live: false, answer: (a) => location.replace(tab.answerUrl(a)) });
  } else if (window.opener) {
    // One request at a time: until it is answered nothing else can take the screen.
    let current: string | null = null;
    const answered = new Set<string>();
    const channel = createChannel(window.opener, named, (request, page) => {
      if (answered.has(request.id) || request.id === current) return;
      if (current) return channel.answer(request.id, { type: "busy" });
      current = request.id;
      void handle(request, {
        page, live: true,
        answer(a) {
          if (a.type !== "sending") { answered.add(request.id); if (current === request.id) current = null; }
          channel.answer(request.id, a);
        },
      });
    });
    window.addEventListener("message", channel.receive);
    show(T.waitingTitle, p(T.waiting), button("open-here", T.openHere, () => { window.removeEventListener("message", channel.receive); home(); }, { look: "quiet", slow: true }));
  } else if (cameBackEmpty(sessionStorage)) {
    notConfirmed("page_silent");
  } else home();
} catch (err) {
  const f = asFailure(err);
  report(f);
  show(T.homeTitle, problem(f.code));
}
