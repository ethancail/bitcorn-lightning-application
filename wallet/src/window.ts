// The wallet window: which screen, in which order.
import { createPublicClient, getAddress, http, isAddressEqual, type Address, type Hex, type LocalAccount } from "viem";
import { english, generateMnemonic, mnemonicToAccount } from "viem/accounts";
import { toWebAuthnAccount } from "viem/account-abstraction";
import {
  assertWhole, checked, countKeys, createPasskey, isWhole, keyChanges, keyFromWords, openWithPasskey, openWithWords, prepare, prove, readKeys, readOwners, settle, sign, signLink, submit,
  toRemove, type Client, type Passkey, type Prepared, type Wallet,
} from "./account.ts";
import { assertChain, MAINNET_ON, NETWORK, storeName } from "./config.ts";
import { createChannel, fromTab, type Alike, type Answer, type Request, type Went } from "./conversation.ts";
import { keep, openDisk, unkeep, type Disk } from "./disk.ts";
import { asFailure, Failure, unanswered, type FailureCode, type WordsFound } from "./failure.ts";
import {
  afterSending, approve, asFarAsKnown, askedBefore, assertNewRef, assertPossible, cents, doubled, figures, findSent, hasNoCapitals, isAllCapitals, isEnded, isSureOf, knowsAll, lastSent, missesOne, noteArrived, noteDoubt, noteEnd, noteTold, notSureOf, noUpTo, openElsewhere, parseAmount, parseRecipient, readBalance, readQuote, recall, recordOf, stillKnown, takeBack, takeUp, unsettled, writeDown,
  wasCollected, type Asked, type AskedIn, type CollectAction, type Ended, type MoneyAction, type Quote, type Recalled, type SentRecord,
} from "./money.ts";
import { account, findMetaMask, signOver } from "./metamask.ts";
import { sameName } from "./names.ts";
import { describeLink, Refused, walletAddress, type Action, type KeyOnWallet } from "./policy.ts";
import type { Sent, WireOperation } from "./protocol.ts";
import { hasTicket, noTicket, payWith, server } from "./server.ts";
import { address, amounts, busy, button, dollars, el, exactly, hint, input, labelled, mark, p, problem, report, sayAgain, show, speak, whileWaiting } from "./ui.ts";
import { failureText, saysUnsent, T } from "./words.ts";

const client = createPublicClient({ chain: NETWORK.chain, transport: http(`${location.origin}/rpc`, { retryCount: 1, timeout: 20_000 }) }) as Client;

// ── Who we are talking to ──────────────────────────────────────────────────
interface Asker {
  /** null: nobody. The member opened the wallet themselves. */
  page: string | null;
  /** Tell the node page. In the same tab this also takes the member back to it. */
  answer(a: Answer): void | Promise<void>;
  /** The member has just been told that these went. The page hears it too, or it would go on saying that it can't tell. */
  told?(them: SentRecord[]): void;
  /** In a window, news can go back while the member reads. In the same tab it can't. */
  live: boolean;
}
/** End a request: the last screen, and the way back to the node page. */
function finish(asker: Asker, answer: Answer, title: string, ...children: (Node | false)[]): void {
  if (asker.live) void asker.answer(answer);
  show(title, ...children, button("close", leaveLabel(asker), () => (asker.live ? window.close() : leave(asker, answer))));
}
/** The answer goes back, and a window closes. What was on screen goes first, so nothing on it can still be approved. */
async function leave(asker: Asker, answer: Answer, ...said: Node[]): Promise<void> {
  if (asker.page) show(T.leavingTitle, ...said, hint(T.leaving));
  await asker.answer(answer);
  if (asker.live) window.close();
}
const leaveLabel = (asker: Asker) => (asker.live ? T.close : asker.page ? T.back : T.sentHome);
const cancel = (asker: Asker, label: string = T.cancel) => button("cancel", label, () => leave(asker, { type: "cancelled" }), { look: "quiet" });

/** Do this for the one asking. What goes wrong has its own screen, and is their answer. */
async function attempt(asker: Asker, what: () => Promise<void> | void): Promise<void> {
  try {
    await what();
  } catch (err) {
    const f = asFailure(err);
    report(f);
    show(T.homeTitle, problem(f.code), asker.page === null ? button("retry", T.again, onItsOwn) : button("leave", leaveLabel(asker), () => leave(asker, { type: "failed", code: f.code })));
  }
}

// ── Nothing leaves without a record of it ──────────────────────────────────
let disk: Disk = { read: false, writes: false };
/** On an approve screen, when a record can't be put on the disk: the member decides, knowing that. */
const noDisk = (): HTMLElement | false => !disk.writes && mark(false, T.noDisk);
/**
 * Right before it goes: written down, and on the disk. What this throws stops it, unsent. `told`: `noDisk` was on the screen that the member approved. Only then it may go with
 * no more than what localStorage makes of it, and never by a request that this browser is sure of (`isSureOf`: `handle` turns that away).
 */
async function noteLeaving(told: boolean, action: MoneyAction | CollectAction, sent: Sent, id: string | null, name: string | undefined, shown: Hex | null): Promise<void> {
  if (!(await writeDown(localStorage, action, sent, id, name, shown))) throw new Failure("already_sent");
  const onDisk = keep(recordOf(localStorage, sent.hash)!);
  if (told || (await onDisk)) return;
  await forget(sent.hash);
  disk = { ...disk, writes: false };
  throw new Failure("not_noted");
}
/** It never left. */
const forget = (hash: Hex): Promise<void> => { void unkeep(hash); return noteEnd(localStorage, hash, null); };

// ── What already left from here comes before anything else is said ─────────
const outcome = (r: SentRecord): Promise<"sent" | Ended | "unsure"> =>
  settle(server, r, 5000).then((txHash) => { r.txHash = txHash; return "sent" as const; }, (err) => {
    const { code } = asFailure(err);
    if (isEnded(code)) return (r.ended = code);
    // For money coming in, USDC knows by itself whether the signature was used. Which transaction it was can wait until the record says.
    return r.auth ? wasCollected(client, r.recipient, r.auth).then((is) => (is ? "sent" as const : "unsure" as const), () => "unsure" as const) : "unsure";
  });
const answerFor = ({ hash, txHash, ended, arrived }: SentRecord): Answer =>
  (txHash ? { type: "sent", txHash, userOpHash: hash } : arrived ? { type: "arrived", userOpHash: hash } : ended ? { type: "failed", code: ended } : { type: "unsure", userOpHash: hash });

/**
 * How a failure is said while the window has this payment or send open for a page. "Nothing was sent" only when it is so for all of this browser: what
 * left from another window is told instead, and while another one could still send it, this one speaks for itself alone. So it does when the page
 * had asked before and this browser doesn't know what came of that (`before`: `seenBefore` in `handle`).
 */
const sayFor = (asked: Asked | AskedIn, before: () => boolean | null) => (code: FailureCode, found?: WordsFound): string => {
  if (!saysUnsent(code)) return failureText(code, undefined, found);
  const it = findSent(localStorage, asked);
  if (it && !it.ended) return failureText(it.txHash ? "already_sent" : "unsure");
  return failureText(code, openElsewhere(localStorage, asked) ? "elsewhere" : before() === false ? "forgotten" : undefined);
};

/** Ask the network about every payment and send nobody has said the end of, and show the member. `asked`: what already left for the request `id`. It isn't asked for again. */
async function lookBack(asker: Asker, then: () => Promise<void> | void, asked?: SentRecord, id?: string): Promise<void> {
  const open = unsettled(localStorage);
  if (open.length) busy(T.lookingBack);
  // Nobody had told the member how these ended. However that turns out now, the same again isn't offered without a word (`doubled`).
  await noteDoubt(localStorage, open.map((r) => r.hash));
  const ends = asked?.txHash || asked?.ended ? [] : await Promise.all(open.map(outcome));
  const mine = open.findIndex((r) => r.hash === asked?.hash);
  const it = open[mine] ?? asked;
  if (it?.txHash) {
    finish(asker, answerFor(it), it.auth ? T.broughtTitle : T.sentTitle, it.auth ? p(T.brought(dollars(BigInt(it.amount)))) : problem("already_sent"));
    await noteEnd(localStorage, it.hash, it.txHash);
    return noteTold(localStorage, it.hash);
  }
  // Money that came in, by USDC's own word, though the record doesn't say yet by which transaction.
  if (it?.auth && (it.arrived || ends[mine] === "sent")) {
    finish(asker, answerFor({ ...it, arrived: true }), T.broughtTitle, p(T.brought(dollars(BigInt(it.amount)))));
    await noteArrived(localStorage, it.hash);
    return noteTold(localStorage, it.hash);
  }
  // This very request, and it moved nothing. Only a new one can ask for it again.
  if (it?.ended && it.id === id) {
    finish(asker, answerFor(it), T.earlierTitle, problem(it.ended));
    return noteEnd(localStorage, it.hash, it.ended);
  }
  if (ends[mine] === "unsure") return finish(asker, answerFor(it), T.unsureTitle, problem("unsure"));
  const next = () => attempt(asker, async () => {
    try { assertChain(await client.getChainId()); } catch (err) { throw unanswered(asFailure(err)) ? err : new Failure("wrong_network", { cause: err }); }
    await then();
  });
  if (!open.length) return next();
  show(T.earlierTitle, ...open.flatMap((r, i) => [p((r.auth ? T.earlierIn : T.earlier)[ends[i]](dollars(BigInt(r.amount)))), address(getAddress(r.recipient))]),
    button("earlier-next", T.next, next), asker.page !== null && cancel(asker));
  // Only now that the member can see it.
  asker.told?.(open.flatMap((r, i) => (r.txHash ? [r] : ends[i] === "sent" ? [{ ...r, arrived: true as const }] : [])));
  for (const [i, r] of open.entries()) {
    if (r.txHash || r.ended) await noteEnd(localStorage, r.hash, r.txHash ?? r.ended!);
    else if (r.auth && ends[i] === "sent") await noteArrived(localStorage, r.hash);
  }
}

// ── The wallet this browser remembers: its address and public key, no secret ─
const STORE = storeName("bitcorn-wallet");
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

/** The wallet to expect: the one asked for, or else the one remembered here, which was on the network before. It refuses no other: only `only` does. */
const expected = (wanted: Address | undefined): Address | undefined => wanted ?? remembered()?.address;

/** The keys each wallet had when it was last opened here. */
const SEEN = "bitcorn-wallet-keys";
const seen = (): Record<Address, Hex[]> => { try { return JSON.parse(localStorage.getItem(SEEN)!) ?? {}; } catch { return {}; } };
const see = (at: Address, owners: KeyOnWallet[]) => localStorage.setItem(SEEN, JSON.stringify({ ...seen(), [at]: owners.map((o) => o.owner) }));

/**
 * What became of asking for the 12 words of each wallet here: `right` once all of them were typed and are that wallet's, `later` when the member put it off. Never the words.
 * New words on screen make all of it void: whoever starts over is told to cross the old ones out, and it can be the wrong paper that is kept.
 */
const ASKED_WORDS = "bitcorn-wallet-words";
type WordsAsked = "right" | "later";
const wordsAsked = (): Record<Address, WordsAsked> => { try { return JSON.parse(localStorage.getItem(ASKED_WORDS)!) ?? {}; } catch { return {}; } };
const noteWords = (at: Address, is: WordsAsked) => localStorage.setItem(ASKED_WORDS, JSON.stringify({ ...wordsAsked(), [at]: is }));

// ── Getting to a wallet ────────────────────────────────────────────────────
type Then = (w: Wallet) => Promise<void> | void;
const only = (wanted: Address | undefined) => (w: Wallet): Wallet => { if (wanted && !isAddressEqual(w.address, wanted)) throw new Failure("wrong_wallet"); return w; };

/** The wallet for this request. `wanted` is the one linked to the node, when there is one. `unlock`: that this browser remembers it isn't enough, the device has to open it now. */
async function withWallet(asker: Asker, wanted: Address | undefined, then: Then, unlock = false): Promise<void> {
  busy(T.homeTitle);
  const known = remembered();
  const choose = () => chooser(asker, wanted, then);
  if (!known || (wanted && !isAddressEqual(known.address, wanted))) return choose();
  try {
    await openedAgain(asker, known, () => (unlock ? choose() : wanted || !asker.page ? then(known) : offerKnown(asker, known, then)), then);
  } catch (err) {
    const { code } = asFailure(err);
    // The network doesn't show it: our node is behind, or all of it was undone. Where any other wallet will do, the member goes on, and this one stays remembered.
    if (code === "wallet_not_shown" && !wanted) return chooser(asker, wanted, then, { notShown: known.address });
    // The one linked to the node: there is nothing to do but to wait, and nothing to make anew.
    if (code === "wallet_not_shown") {
      report(asFailure(err));
      return show(T.homeTitle, problem(code), button("retry", T.again, () => withWallet(asker, wanted, then, unlock)),
        button("leave", leaveLabel(asker), () => leave(asker, { type: "failed", code }), { look: "plain" }));
    }
    if (code !== "passkey_unknown") throw err;
    // Its passkey was turned off since, from another device. This browser forgets it, says so, and the member picks again.
    localStorage.removeItem(STORE);
    await tellChanges(asker, known.address, (await readOwners(client, known.address)) ?? [], choose, then);
  }
}

/** Every time a wallet is opened: is this key still on it, and are the others the ones this browser last saw? `then` goes on with whatever wallet a recovery from here ends in. */
const openedAgain = async (asker: Asker, w: Wallet, next: () => Promise<void> | void, then: Then) => tellChanges(asker, w.address, await readKeys(client, w), next, then);
function tellChanges(asker: Asker, at: Address, owners: KeyOnWallet[], next: () => Promise<void> | void, then: Then): Promise<void> | void {
  const before = seen()[at];
  const { on, off } = keyChanges(before ?? [], owners.map((o) => o.owner));
  if (!before || on + off === 0) {
    see(at, owners);
    return next();
  }
  // Both in the same look, so that habit picks neither.
  show(T.changedTitle(on), p(T.changed(on, off)), p(T.changedText),
    button("it-was-me", T.changedMe, () => { see(at, owners); return next(); }, { look: "plain", slow: true }),
    button("not-me", T.changedNotMe, () => recover(asker, () => tellChanges(asker, at, owners, next, then), at, then), { look: "plain" }),
    asker.page !== null && cancel(asker));
}

/** For a device that hasn't the passkey this browser remembers, but has another one that opens the same wallet. */
const another = (at: Address, then: Then) => button("other-passkey", T.otherPasskey, async () => {
  const w = only(at)(await openWithPasskey(client, at));
  remember(w);
  await then(w);
}, { look: "plain" });

function offerKnown(asker: Asker, known: Wallet, then: Then): void {
  show(T.useTitle, p(T.useText), labelled(T.address, address(known.address)),
    button("use", T.useButton, () => then(known), { slow: true }),
    button("other", T.useOther, () => chooser(asker, undefined, then), { look: "plain" }), cancel(asker));
}

/** Under an unlock that failed: the other ways to this same wallet. This device may have lost what opens it, and then no trying again helps. */
const otherWays = (asker: Asker, wallet: Wallet, goBack: () => void, then: Then) => [p(T.cantUnlock(wallet.way)), another(wallet.address, then),
  button("recover", T.lostPhone, () => recover(asker, goBack, wallet.address, then), { look: "plain" })];

/** `notShown`: the wallet this browser remembers, when the network doesn't show it. `back`: to the wallet that is open, on the wallet's own page. */
function chooser(asker: Asker, wanted: Address | undefined, then: Then, more: { notShown?: Address; back?: () => void } = {}): void {
  const arrive: Then = async (w) => { remember(w); await then(w); };
  const open = (label: string, look: "main" | "quiet") => button("find", label, async () => {
    const w = only(wanted)(await openWithPasskey(client, expected(wanted)).catch((err) => {
      // The browser doesn't say which: cancelled, or nothing saved here to open it with. Only this button is for someone who may be on a new device.
      const f = asFailure(err);
      throw f.code === "passkey_cancelled" ? new Failure("passkey_not_opened", { cause: err }) : f;
    }));
    await openedAgain(asker, w, () => arrive(w), arrive);
  }, { look });
  const lost = button("recover", T.lostPhone, () => recover(asker, () => chooser(asker, wanted, then, more), wanted, arrive), { look: asker.page && !wanted ? "quiet" : "plain" });
  const missing = more.notShown ? [mark(false, T.notShown), address(more.notShown), button("retry", T.again, () => withWallet(asker, wanted, then), { look: "plain" })] : [];
  // Only a node can ask for a new wallet, and only when it has none linked.
  if (asker.page && !wanted) {
    // Before anyone writes 12 words down for a wallet that BitCorn won't pay for.
    const paidFor = (next: () => void) => () => { if (!hasTicket()) throw new Failure(noTicket()); next(); };
    show(T.createTitle, ...missing, p(T.create), p(T.choose),
      button("backup-words", T.chooseWords, paidFor(() => { localStorage.removeItem(ASKED_WORDS); showWords(asker, generateMnemonic(english), arrive); })), hint(T.chooseWordsText),
      open(T.haveOne, "quiet"), lost, cancel(asker));
  } else if (more.back) {
    show(T.openOther, p(T.openOtherText), open(T.openButton, "main"), lost, button("cancel", T.cancel, more.back, { look: "quiet" }));
  } else {
    show(asker.page ? T.openTitle : T.homeTitle, ...missing, p(asker.page ? T.openText : T.homeIntro), open(T.openButton, "main"), lost, asker.page !== null && cancel(asker));
  }
}

// ── Making one: the way back in comes first ────────────────────────────────
/** Nor by "select all": not every browser leaves out what can't be selected. */
document.addEventListener("copy", (e) => { if (document.querySelector("#words")) e.preventDefault(); });
function showWords(asker: Asker, words: string, then: Then): void {
  show(T.wordsTitle, p(T.words1), el("ol", { id: "words", class: "words" }, ...words.split(" ").map((w) => el("li", {}, w))), hint(T.words2), hint(T.wordsNode(location.host)),
    button("words-done", T.wordsDone, () => checkWords(asker, words, then)), cancel(asker));
}

/** Where all 12 are typed. */
function wordsField(label: string) {
  const field = el("textarea", { id: "recovery-words", rows: "3", autocomplete: "off", autocapitalize: "none", autocorrect: "off", spellcheck: "false" });
  return { field, row: el("div", { class: "field" }, el("label", { for: "recovery-words" }, label), field) };
}

/** All 12 from the paper, while a mistake on it can still be put right: these words are on no screen again once the wallet is made. Whoever doesn't want to now checks two of them. */
function checkWords(asker: Asker, words: string, then: Then): void {
  const { field, row } = wordsField(T.checkAll);
  const said = el("p", { class: "hint", role: "status" });
  // Only here: what is pasted says nothing about the paper. Where a member gets back in, any way of putting the words in is good.
  for (const way of ["paste", "drop"]) field.addEventListener(way, (e) => { e.preventDefault(); said.textContent = T.noPaste; });
  show(T.checkTitle, row, said,
    button("check", T.next, () => {
      if (keyFromWords(field.value).address !== mnemonicToAccount(words).address) throw new Failure("wrong_word");
      firstPasskey(asker, words, then, "right");
    }),
    button("two-only", T.checkTwo, () => checkTwo(asker, words, then), { look: "plain" }),
    button("again", T.showWords, () => showWords(asker, words, then), { look: "plain" }), cancel(asker));
}

function checkTwo(asker: Asker, words: string, then: Then): void {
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
      firstPasskey(asker, words, then, "later");
    }),
    button("again", T.showWords, () => showWords(asker, words, then), { look: "plain" }), cancel(asker));
}

function firstPasskey(asker: Asker, words: string, then: Then, asked: WordsAsked): void {
  const starter = mnemonicToAccount(words);
  const at = walletAddress(starter.address);
  show(T.passkeyTitle, p(T.passkey), p(T.sharedAccount), button("make-passkey", T.passkeyButton, async () => {
    const passkey = await createPasskey(nameFor(at), at, "words");
    await setUp({ asker, starter, passkey, asked, then });
  }), cancel(asker));
}

/** With the day, because a device keeps the older ones too. */
const nameFor = (at: Address) => `BitCorn wallet${MAINNET_ON ? "" : " (test)"} ${at.slice(0, 6)}…${at.slice(-4)}, ${new Date().toISOString().slice(0, 10)}`;

interface SetUp { asker: Asker; /** The key the 12 words make. */ starter: LocalAccount; passkey: Passkey; /** Were all 12 typed? */ asked: WordsAsked; then: Then }

/** Put the wallet on the network, with its recovery, before anyone can use it. Safe to repeat: it looks at what is there first. */
async function setUp(s: SetUp): Promise<void> {
  busy(T.settingUp, T.settingUpText);
  const { starter, passkey } = s;
  const way = "words";
  const starting: Wallet = { address: walletAddress(starter.address), signer: starter, ownerIndex: 0, way };
  try {
    let there = await readOwners(client, starting.address);
    if (!there?.some((o) => isOf(passkey, o))) {
      // The recovery words sign their own wallet into being, so we know they work. A first try that failed on the network
      // can leave the wallet there with only the words on it: then the passkey is put on.
      await run(starting, !there ? { kind: "create", starter: starter.address, passkey: passkey.publicKey, backup: null } : { kind: "recover", passkey: passkey.publicKey, removed: [] });
      there = await readOwners(client, starting.address);
    }
    const mine = there?.find((o) => isOf(passkey, o));
    // Not until the chain shows all of it: the passkey, and the words.
    if (!mine || !isWhole(there!, starting.address, way)) throw new Failure("setup_unsure");
    const wallet: Wallet = { address: starting.address, signer: passkey, ownerIndex: Number(mine.index), way };
    remember(wallet);
    see(wallet.address, there!);
    // Not before the wallet is there and this page knows it: whoever is interrupted here is asked again.
    noteWords(wallet.address, s.asked);
    await s.then(wallet);
  } catch (err) {
    const f = asFailure(err);
    report(f);
    show(T.settingUp, problem(setUpFailure(f.code)), button("retry", T.again, () => setUp(s)), cancel(s.asker));
  }
}

/** Nobody typed an amount or an address here. */
const setUpFailure = (code: FailureCode): FailureCode => (code === "would_fail" ? "setup_failed" : code);

const isOf = (passkey: Passkey, o: { owner: Hex }) => o.owner.toLowerCase() === passkey.publicKey.toLowerCase();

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
    throw new Failure(f.code === "unsure" ? "setup_unsure" : isEnded(f.code) ? "setup_failed" : f.code, { cause: err });
  }
}

// ── Getting back in ────────────────────────────────────────────────────────
/** `wanted`: the wallet asked for. Any other is refused before anything on it is changed. */
function recover(asker: Asker, goBack: () => void, wanted: Address | undefined, then: Then): void {
  const right = only(wanted);
  const back = button("recover-back", T.cancel, goBack, { look: "quiet" });
  show(T.recoverTitle, p(T.recover),
    button("recover-words", T.recoverWords, () => {
      const { field, row } = wordsField(T.type);
      show(T.typeTitle, asker.page !== null && p(T.typeNode(location.host)), row,
        button("words-open", T.next, async () => {
          const opened = right(await openWithWords(client, field.value, expected(wanted)));
          noteWords(opened.address, "right"); // all 12 typed, and they opened it: no better check of the paper than that
          field.value = "";
          await replacePasskey(asker, opened, then);
        }), back);
    }),
    button("recover-device", T.recoverDevice, async () => replacePasskey(asker, right(await openWithPasskey(client, expected(wanted))), then), { look: "plain" }), back);
}

/**
 * A new passkey on, and every other one off, in one step. The key the member still has, words or passkey, approves it.
 * What is said afterwards: how many passkeys the operation that ran took off, once the chain shows they are gone, and what it shows is left.
 */
async function replacePasskey(asker: Asker, by: Wallet, then: Then): Promise<void> {
  const how = by.signer.type === "webAuthn" ? "passkey" : "words";
  /** The keys the member was last told about, here. */
  let told = (await readOwners(client, by.address)) ?? [];
  /** How many passkeys the newest operation takes off. */
  let off = 0;
  const what = (now: KeyOnWallet[]) => {
    const { passkeys, other } = countKeys(toRemove(now, by), by.address);
    return [p(T.turnsOff(how, passkeys, other, by.way === "device")), p(T.stays(how, by.way === "words" && countKeys(now, by.address).starter))];
  };
  // The one thing to do before tapping comes first. What a thief can leave behind is said once, on "You're back in".
  show(T.replaceTitle, mark(false, T.stolenPhone), ...what(told), hint(T.passkeyIs), button("make-passkey", T.passkeyButton, async () => {
    const passkey = await createPasskey(nameFor(by.address), by.address, by.way, by.signer.type === "webAuthn" ? [by.signer.id] : []);
    show(T.tryNewTitle, p(T.tryNew), button("try-passkey", T.tryButton, async () => {
      await prove(passkey);
      await turnOn(passkey);
    }), cancel(asker));
  }, {
    onFailure(f) {
      if (f.code !== "passkey_same_device" || how !== "passkey") return false;
      report(f);
      show(T.sameDeviceTitle, p(T.sameDevice(by.way)),
        // By way of `openedAgain`, as every opening: if a key came on or went off since, the member is asked about it first.
        button("find", T.openButton, () => openedAgain(asker, by, () => { remember(by); return then(by); }, then)),
        button("one-more", T.oneMore, () => replacePasskey(asker, by, then), { look: "plain" }), cancel(asker));
      return true;
    },
  }), cancel(asker));

  async function turnOn(passkey: Passkey): Promise<void> {
    busy(T.recovering);
    try {
      const owners = (await readOwners(client, by.address)) ?? [];
      if (owners.some((o) => isOf(passkey, o))) return await done(passkey);
      const removed = toRemove(owners, by);
      const prepared = await prepare(client, server, by, { kind: "recover", passkey: passkey.publicKey, removed });
      const go = async () => {
        off = countKeys(removed, by.address).passkeys;
        const { op, sent } = await sign(client, prepared);
        busy(T.recovering);
        await send(op, sent);
        await done(passkey);
      };
      const now = keyChanges(told.map((o) => o.owner), owners.map((o) => o.owner));
      const changed = now.on + now.off > 0;
      // The 12 words approve it by themselves, unless what the member was told isn't true any more.
      if (how === "words" && !changed) return await go();
      show(T.approveOldTitle, changed && el("p", { class: "problem", role: "alert" }, T.changedNow(now.on, now.off)), how === "passkey" && p(T.approveOld), ...what(owners), hint(T.passkeyIs),
        button("approve", T.approveOldButton, go, { slow: true, onFailure: (f) => failed(f, passkey) }), cancel(asker));
      told = owners;
    } catch (err) {
      failed(asFailure(err), passkey);
    }
  }
  function failed(f: Failure, passkey: Passkey): boolean {
    report(f);
    // A key that came on while this was running: start over, and take that one off too.
    const again = f.code === "keys_left" ? () => replacePasskey(asker, by, then) : () => turnOn(passkey);
    show(T.recovering, problem(setUpFailure(f.code)), button("retry", T.again, again), cancel(asker));
    return true;
  }
  async function done(passkey: Passkey): Promise<void> {
    const owners = (await readOwners(client, by.address)) ?? [];
    const mine = owners.find((o) => isOf(passkey, o));
    if (!mine) throw new Failure("setup_unsure");
    if (toRemove(owners, by).some((o) => !isOf(passkey, o))) throw new Failure("keys_left");
    // The one to go on with is one this device has. The keys aren't noted as seen: the next opening asks the member about them once.
    const wallet: Wallet = passkey.away && how === "passkey" ? by : { address: by.address, signer: passkey, ownerIndex: Number(mine.index), way: by.way };
    remember(wallet);
    show(T.recoveredTitle, p(T.recovered(off, passkey.away === true)), keysOf(owners, wallet), hint(T.passkeyIs), p(T.stolenPhoneAfter), p(T.stolenWallet), button("ready", T.next, () => then(wallet)));
  }
}

/**
 * One more device on a wallet with 12 words, for whoever wants it. It only ever adds: nothing comes off, the words least of all (`removed`). BitCorn pays for it as for getting back in, which
 * is the same operation. Nor are the keys noted as seen: whoever had this phone for a minute can do this too, so the next opening asks the member about it once.
 */
function addDevice(wallet: Wallet): void {
  const back = () => button("cancel", T.cancel, () => balance(wallet), { look: "quiet" });
  show(T.oneMore, p(T.addDevice), p(T.second), hint(T.passkeyIs), button("make-second", T.passkeyButton, async () => {
    const extra = await createPasskey(nameFor(wallet.address), wallet.address, wallet.way, wallet.signer.type === "webAuthn" ? [wallet.signer.id] : [], true);
    show(T.tryNewTitle, p(T.tryAdded), button("try-passkey", T.tryButton, async () => {
      await prove(extra);
      await turnOn(extra);
    }), back());
  }), back());

  async function turnOn(extra: Passkey): Promise<void> {
    const failed = (f: Failure): boolean => {
      report(f);
      show(T.oneMore, problem(setUpFailure(f.code)), button("retry", T.again, () => turnOn(extra)), back());
      return true;
    };
    const done = (owners: KeyOnWallet[]): void => {
      if (!owners.some((o) => isOf(extra, o))) throw new Failure("setup_unsure");
      show(T.addedTitle, p(T.added), keysOf(owners, wallet), hint(T.passkeyIs), button("close", T.sentHome, () => balance(wallet)));
    };
    busy(T.adding);
    try {
      // An earlier try can have gone through after all.
      const owners = await readKeys(client, wallet);
      if (owners.some((o) => isOf(extra, o))) return done(owners);
      const prepared = await prepare(client, server, wallet, { kind: "recover", passkey: extra.publicKey, removed: [] });
      show(T.approveOldTitle, p(T.approveOld), button("approve", T.approveOldButton, async () => {
        const { op, sent } = await sign(client, prepared);
        busy(T.adding);
        await send(op, sent);
        done(await readKeys(client, wallet));
      }, { slow: true, onFailure: failed }), back());
    } catch (err) {
      failed(asFailure(err));
    }
  }
}

/**
 * The node asked whether the wallet opens on this device, and something else opened it: the old phone by its QR code, or a security key. That is a real way in, and says nothing
 * about this device: whoever is told that it opens here gives the old phone away. So the node isn't told, unless this device is set up now and has unlocked it itself (`then`).
 */
function openedElsewhere(asker: Asker, wallet: Wallet, then: Then): void {
  show(T.awayTitle, p(T.away), button("set-up-here", T.replaceTitle, () => replacePasskey(asker, wallet, then)),
    button("close", leaveLabel(asker), () => leave(asker, { type: "cancelled" }), { look: "plain" }));
}

/** How many keys open this wallet, in plain words, so one the member doesn't know of can be noticed. */
function keysOf(owners: KeyOnWallet[], wallet: Wallet): HTMLElement {
  const { passkeys, starter, other } = countKeys(owners, wallet.address);
  return labelled(T.keysLabel, T.keys(passkeys, starter && wallet.way === "words", other));
}

// ── Linking ────────────────────────────────────────────────────────────────
/** `linked`: the wallet the node has linked now. When it is another one, the member is asked whether this one may take its place, with both in full. */
async function link(asker: Asker, wallet: Wallet, message: string, linked: Address | undefined, failed?: Failure): Promise<void> {
  let d;
  try {
    d = describeLink(message, wallet.address, asker.page!);
  } catch (err) {
    throw new Failure(err instanceof Refused && err.message === "expired" ? "link_expired" : "link_refused", { cause: err });
  }
  await assertWhole(client, wallet);
  const old = linked && !isAddressEqual(linked, wallet.address) ? linked : null;
  // All that is signed stays in sight, also the node's ID: a wrong one only the member can notice (SECURITY.md, "Someone on the farm's Wi-Fi").
  const node = labelled(T.linkNode, el("div", { class: "id" }, d.member));
  const page = labelled(old ? T.linkPage : T.linkHere, d.page);
  show(old ? T.replaceLinkTitle : T.linkTitle, failed ? problem(failed.code) : false, old && p(T.replaceLink), !failed && p(old ? T.replaceSign : T.link),
    ...(old ? [labelled(T.linkedNow, address(getAddress(old))), labelled(T.linkNew, address(wallet.address)), node, page] : [page, labelled(T.linkWallet, address(wallet.address)), node]),
    button("approve", old ? T.replaceLinkButton : T.linkButton, async () => {
      const signature = await signLink(client, wallet, message);
      const answer: Answer = { type: "linked", message, signature };
      if (asker.live) finish(asker, answer, T.linkedTitle, p(T.linked));
      else await leave(asker, answer);
    }, { slow: true, onFailure: (f) => { void attempt(asker, () => link(asker, wallet, message, linked, f)); return true; } }),
    ...(failed?.code === "passkey_cancelled" ? otherWays(asker, wallet, () => link(asker, wallet, message, linked, failed), (w) => link(asker, w, message, linked))
      : [failed ? another(wallet.address, (w) => link(asker, w, message, linked)) : hint(T.unlockHint)]), cancel(asker));
}

// ── Paying and sending ─────────────────────────────────────────────────────
/** Coinbase's yes lasts two minutes. This leaves half a minute of it to unlock and send. */
const TOO_LONG_MS = 90 * 1000;

/** What is on screen stays there. What is behind it holds room in everybody's day (SECURITY.md, "Holding room without paying"), so only the member's tap asks for it anew. `changed` hears of each new one. */
function keepFresh<T>(first: T, get: () => Promise<T>, changed: (now: T) => void) {
  let now = first;
  let at = Date.now();
  let going: Promise<void> | null = null;
  const renew = (): Promise<void> => {
    const started = Date.now();
    return (going ??= get().then((next) => { now = next; at = started; changed(next); }).finally(() => { going = null; }));
  };
  return {
    renew,
    /** For the member's tap: one that is still good. */
    async take(): Promise<T> {
      if (going) await going.catch(() => {});
      if (Date.now() - at > TOO_LONG_MS) await renew();
      return now;
    },
  };
}

/** Another window can send what is on this screen, or the same money by a request of its own. Then this one starts over, and tells. */
function whileOpen(on: Node, left: () => boolean, restart: () => Promise<void>): void {
  const hear = () => {
    if (on.isConnected && !left()) return;
    removeEventListener("storage", hear);
    if (on.isConnected) void restart();
  };
  addEventListener("storage", hear);
}

function onDay(at: number): string {
  const day = new Date(at);
  return T.on(day.toLocaleDateString("en-US", { month: "short", day: "numeric" }), day.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }));
}
/** One like this left before, lately or with nobody to say how that ended. Said on the approve screen each time (`doubled` in money.ts). */
function twice(kind: "pay" | "send" | "collect", it: SentRecord | undefined): HTMLElement | false {
  if (!it) return false;
  const m = mark(false, T.twice[kind](dollars(BigInt(it.amount)), it.at ? onDay(it.at) : "", Boolean(it.txHash || it.arrived)));
  m.id = "twice";
  return m;
}

/** The same by the node's word: only where this browser remembers none itself, and it changes nothing but this line. */
function nodeSaysTwice(it: Alike | undefined): HTMLElement | false {
  if (!it) return false;
  const m = mark(false, T.nodeTwice(dollars(BigInt(it.amount)), onDay(it.at), it.read));
  m.id = "node-twice";
  return m;
}

/** What came before this screen. `moved`: the member has seen that the name leads to another address now. `before`: `seenBefore` in `handle`. */
interface Before { moved?: boolean; before?: () => boolean | null; /** The node's word of one like it. */ alike?: Alike }

/** `asked`: the page's request, when a page asked. `restart`: from the top, when another tab turns out to have sent this very payment. */
async function money(asker: Asker, wallet: Wallet, wanted: MoneyAction, asked: Asked | null, restart: () => Promise<void>, seen: Before = {}): Promise<void> {
  const id = asked?.id ?? null;
  const name = asked?.name;
  const recalled = recall(localStorage, wanted.recipient, name);
  if (name && recalled.is === "moved" && !seen.moved) {
    return show(T.movedTitle(name), p(T.moved), labelled(T.movedBefore, address(recalled.before)), labelled(T.movedNow, address(getAddress(wanted.recipient))),
      button("cancel", T.movedStop, () => leave(asker, { type: "cancelled" })),
      button("go-on", T.movedGoOn, () => money(asker, wallet, wanted, asked, restart, { ...seen, moved: true }), { look: "plain", slow: true }));
  }
  /** It left from another window, or may have. Then that is what is told, and it isn't offered for approval again. */
  const left = () => { const it = asked && findSent(localStorage, asked); return Boolean(it && !it.ended); };
  const again = () => (left() ? restart() : money(asker, wallet, wanted, asked, restart, seen));
  const pay = wanted.kind === "pay";
  const heading = pay ? T.payTitle : T.sendTitle;
  const stop = (f: Failure) => {
    report(f);
    if (left()) return void restart();
    show(heading, problem(f.code), button("retry", T.again, again), ...(f.code === "passkey_cancelled" ? otherWays(asker, wallet, again, (w) => money(asker, w, wanted, asked, restart, seen)) : []),
      button("leave", leaveLabel(asker), () => leave(asker, { type: "failed", code: f.code }), { look: "quiet" }));
  };
  busy(T.gettingReady);
  try {
    await (pay ? assertWhole : readKeys)(client, wallet);
    await assertPossible(client, wallet.address, wanted);
    const get = async (): Promise<{ prepared: Prepared; quote: Quote }> => {
      const prepared = await prepare(client, server, wallet, wanted);
      return { prepared, quote: await readQuote(client, prepared.action as MoneyAction) };
    };
    const first = await get();
    // From here on, only what the operation itself says.
    const table = ({ prepared, quote }: typeof first) => {
      const f = figures(prepared.action as MoneyAction, quote);
      return pay ? amounts([T.leaves, `$${f.leaves}`], [T.fee(f.rate), `$${f.fee}`], [T.receives, `$${f.receives}`]) : amounts([T.moves, dollars(wanted.amount)], [T.noFee, T.none]);
    };
    /** What the member sees now. Whatever they approve has this fee, or isn't sent. */
    let shown = first;
    let figuresOnScreen = table(first);
    const changed = el("div");
    const fresh = keepFresh(first, get, (now) => {
      if (now.quote.fee === shown.quote.fee && now.quote.net === shown.quote.net) return;
      const next = table(now);
      figuresOnScreen.replaceWith(next);
      [shown, figuresOnScreen] = [now, next];
      changed.replaceChildren(problem("fee_changed"));
    });
    const action = first.prepared.action as MoneyAction;
    const to = getAddress(action.recipient);
    const alike = () => doubled(localStorage, { sender: wallet.address, recipient: to, amount: String(action.amount), into: false });
    const like = alike();
    const unsafe = noDisk();
    const told = unsafe !== false;

    let out: Sent | null = null;
    const yes = button("approve", pay ? (like ? T.payAgain : T.approve) : like ? T.sendAgain : T.approveSend, async () => {
      const agreed = shown.quote;
      const { prepared } = await fresh.take();
      if (shown.quote !== agreed) throw new Failure("fee_changed");
      const { txHash, userOpHash } = await approve(agreed, prepared, {
        quote: () => readQuote(client, action),
        sign: (x) => sign(client, x),
        async sending(sent) {
          await noteLeaving(told, action, sent, id, name, like?.hash ?? null);
          out = sent;
          if (asker.live) asker.answer({ type: "sending", userOpHash: sent.hash });
          busy(T.sending, T.sendingText, T.sendingLong);
        },
        submit: (op, sent) => submit(server, op, sent),
      });
      await noteEnd(localStorage, userOpHash, txHash);
      await noteTold(localStorage, userOpHash);
      const answer: Answer = { type: "sent", txHash, userOpHash };
      const said = p((pay ? T.paid : T.sent)(dollars(action.amount), name));
      if (asker.live || !asker.page) finish(asker, answer, T.sentTitle, said);
      else await leave(asker, answer, said);
    }, {
      slow: true,
      onFailure(raw) {
        if (!out) {
          if (raw.code === "already_sent") void restart(); // says what became of the other one
          // This request can't send it any more. One that wasn't noted can go by a new one, which then knows of that.
          else if (raw.code === "withdrawn" || (raw.code === "not_noted" && asked)) finish(asker, { type: "failed", code: raw.code }, heading, problem(raw.code));
          // Not out yet, and the member stays where they were, with the new figures and that they are new.
          else if (raw.code === "fee_changed") { report(raw); void fresh.renew().catch(stop); }
          // A cancelled unlock can be tried again right here.
          else stop(raw);
          return true;
        }
        const after = afterSending(raw);
        if (after.code === "unsure") {
          const answer: Answer = { type: "unsure", userOpHash: out.hash };
          if (asker.page !== null) return finish(asker, answer, T.unsureTitle, problem("unsure")), true;
          // No page keeps it in a list, so what is in doubt is named here, and home goes on naming it (`balance`).
          show(T.unsureTitle, problem("unsure"), amounts([T.moves, dollars(action.amount)]), labelled(T.to, address(to)),
            button("check-again", T.checkAgain, onItsOwn), button("close", leaveLabel(asker), () => leave(asker, answer), { look: "quiet" }));
          return true;
        }
        void (isEnded(after.code) ? noteEnd(localStorage, out.hash, after.code) : forget(out.hash)).finally(() => finish(asker, { type: "failed", code: after.code }, heading, problem(after.code)));
        return true;
      },
    });
    const before = seen.before?.();
    const notGone = before === true;
    show(notGone ? (pay ? T.payNotGone : T.sendNotGone) : heading, notGone && p(T.notGone), before === false && mark(false, T.noMemory), unsafe, twice(wanted.kind, like) || nodeSaysTwice(seen.alike), changed,
      figuresOnScreen, !pay && exactly(action.amount), whom(to, name, recalled, pay), p(pay ? T.payFinal : T.sendFinal), yes, hint(T.unlockHint), cancel(asker, notGone ? T.cancelIt : T.cancel));
    if (like?.txHash) asker.told?.([like]);
    whileOpen(yes, () => left() || alike()?.hash !== like?.hash, restart);
  } catch (err) {
    stop(asFailure(err));
  }
}

// ── Bringing money over ────────────────────────────────────────────────────
/** From the member's MetaMask into this wallet: MetaMask signs once, and this wallet collects it. Nobody but this wallet can use that signature, so until it is sent from here nothing has moved. */
function bringOver(asker: Asker, wallet: Wallet, asked: AskedIn, restart: () => Promise<void>, before: () => boolean | null, failed?: Failure): void {
  const again = (f: Failure) => { report(f); bringOver(asker, wallet, asked, restart, before, f); return true; };
  show(T.bringTitle, failed ? problem(failed.code) : p(before() ? T.collectNotGone : T.bring), before() === false && mark(false, T.noMemory), labelled(T.intoWallet, address(wallet.address)),
    button("metamask", T.bringButton, async () => {
      const mm = await findMetaMask();
      if (!mm) throw new Failure("no_metamask");
      const from = await whileWaiting(T.metaMaskWaits, account(mm));
      const has = isAddressEqual(from, wallet.address) ? 0n : await readBalance(client, from);
      if (has === 0n) throw new Failure("metamask_empty");
      const amount = input("bring-amount", T.bringHow, { inputmode: "decimal", value: cents(has) });
      show(T.bringTitle, amount.row, hint(T.inMetaMask(dollars(has))), exactly(has), labelled(T.fromAccount, address(from)), labelled(T.intoWallet, address(wallet.address)),
        button("bring-sign", T.bringSign, async () => {
          const units = allOr(has, amount.field.value);
          if (units > has) throw new Failure("too_little_usdc");
          const { timestamp } = await client.getBlock();
          await collect(asker, wallet, await whileWaiting(T.metaMaskWaits, signOver(mm, from, wallet.address, units, timestamp)), asked, restart, before);
        }), hint(T.bringCheck), cancel(asker));
    }, { onFailure: again }), hint(T.bringHint), cancel(asker));
}

async function collect(asker: Asker, wallet: Wallet, wanted: CollectAction, asked: AskedIn, restart: () => Promise<void>, before: () => boolean | null): Promise<void> {
  const again = () => collect(asker, wallet, wanted, asked, restart, before);
  const stop = (f: Failure) => {
    report(f);
    if (findSent(localStorage, asked)) return void restart();
    // The same money came over from another window meanwhile: this one is shown again, and tells of that.
    if (f.code === "already_sent") return void again();
    // The signature may have run out meanwhile: start over with a new one. This one can't be used by anybody else.
    show(T.bringApprove, problem(f.code), button("retry", T.again, f.code === "would_fail" ? () => bringOver(asker, wallet, asked, restart, before) : again),
      ...(f.code === "passkey_cancelled" ? otherWays(asker, wallet, again, (w) => collect(asker, w, wanted, asked, restart, before)) : []),
      button("leave", leaveLabel(asker), () => leave(asker, { type: "failed", code: f.code }), { look: "quiet" }));
  };
  busy(T.gettingReady);
  try {
    await assertWhole(client, wallet);
    const get = () => prepare(client, server, wallet, wanted);
    const first = await get();
    const fresh = keepFresh(first, get, () => {});
    const action = first.action as CollectAction;
    const like = doubled(localStorage, { sender: wallet.address, recipient: getAddress(action.from), amount: String(action.amount), into: true });
    const amount = dollars(action.amount);
    const free = { fee: 0n, net: action.amount };
    const unsafe = noDisk();
    const told = unsafe !== false;
    let out: Sent | null = null;
    const yes = button("approve", like ? T.bringMore : T.bringYes, async () => {
      const { txHash, userOpHash } = await approve(free, await fresh.take(), {
        quote: async () => free,
        sign: (x) => sign(client, x),
        async sending(sent) {
          await noteLeaving(told, action, sent, asked.id, undefined, like?.hash ?? null);
          out = sent;
          if (asker.live) asker.answer({ type: "sending", userOpHash: sent.hash });
          busy(T.sending, T.sendingText, T.sendingLong);
        },
        submit: (op, sent) => submit(server, op, sent),
      });
      await noteEnd(localStorage, userOpHash, txHash);
      await noteTold(localStorage, userOpHash);
      const answer: Answer = { type: "sent", txHash, userOpHash };
      if (asker.live) finish(asker, answer, T.broughtTitle, p(T.brought(amount)));
      else await leave(asker, answer, p(T.brought(amount)));
    }, {
      slow: true,
      onFailure(raw) {
        if (!out && raw.code === "not_noted") return finish(asker, { type: "failed", code: raw.code }, T.bringApprove, problem(raw.code)), true;
        if (!out) return stop(raw), true;
        const after = afterSending(raw);
        const { hash } = out;
        if (after.code !== "unsure") {
          void (isEnded(after.code) ? noteEnd(localStorage, hash, after.code) : forget(hash)).finally(() => finish(asker, { type: "failed", code: after.code }, T.bringApprove, problem(after.code)));
          return true;
        }
        // Silence is never "nothing moved". USDC says whether the signature was used.
        void wasCollected(client, action.from, action.nonce).catch(() => false).then((is) =>
          (is ? finish(asker, { type: "arrived", userOpHash: hash }, T.broughtTitle, p(T.brought(amount))) : finish(asker, { type: "unsure", userOpHash: hash }, T.unsureTitle, problem("unsure"))));
        return true;
      },
    });
    show(T.bringApprove, before() === false && mark(false, T.noMemory), unsafe, twice("collect", like), amounts([T.comesIn, amount], [T.noFee, T.none]), exactly(action.amount), labelled(T.fromAccount, address(action.from)), labelled(T.intoWallet, address(wallet.address)),
      p(T.bringFinal), yes, hint(T.unlockHint), cancel(asker));
    if (like?.txHash || like?.arrived) asker.told?.([like]);
  } catch (err) {
    stop(asFailure(err));
  }
}

/**
 * Whom it goes to. The name is only the node's word, so the address is always there in full, and under it what this browser remembers of it by
 * itself: a device on the farm's network can change a name on the node, and can't change that.
 */
function whom(to: Address, name: string | undefined, recalled: Recalled, pay: boolean): HTMLElement {
  const as = recalled.is === "known" ? recalled.as : null;
  const remembered = recalled.is !== "known" ? mark(false, pay ? T.firstPay : T.firstSend)
    : name && as && !sameName(name, as) ? mark(false, T.otherName(as, name))
    : name && !as ? mark(false, T.noNameThen)
    : mark(true, name && as ? T.sameAsBefore : T.paidBefore(as));
  return labelled(T.to, el("div", { class: "whom" }, name ? el("div", { class: "name" }, `“${name}”`) : null, name ? hint(T.nameFromNode) : null, address(to), remembered));
}

// ── On its own: the member's way out, with no node ─────────────────────────
const nobody: Asker = { page: null, live: false, answer: () => home() };
const onItsOwn = async (): Promise<void> => { disk = await openDisk(localStorage); return lookBack(nobody, home); };

function home(): void {
  void attempt(nobody, () => withWallet(nobody, undefined, balance));
}

async function balance(wallet: Wallet): Promise<void> {
  busy(T.homeTitle);
  try {
    const [has, owners] = await Promise.all([readBalance(client, wallet.address), readOwners(client, wallet.address)]);
    if (!owners) throw new Failure("wallet_not_shown"); // it was there a moment ago. Never "no way back in", or "0 passkeys"
    const last = lastSent(localStorage, wallet.address);
    // Of this wallet alone: the list has every wallet's of this browser.
    const open = unsettled(localStorage).filter((r) => isAddressEqual(r.sender, wallet.address));
    const copied = el("p", { class: "hint", role: "status" });
    // Only while they still open it: then there is something to check.
    const words = wallet.way === "words" && countKeys(owners, wallet.address).starter;
    show(T.homeTitle, ...open.flatMap((r) => [mark(false, (r.auth ? T.earlierIn : T.earlier).unsure(dollars(BigInt(r.amount)))), address(getAddress(r.recipient))]),
      open.length > 0 && button("check-again", T.checkAgain, onItsOwn, { look: "plain" }), amounts([T.balance, dollars(has)]), exactly(has), hint(T.held), labelled(T.address, address(wallet.address)),
      button("copy", T.copy, async () => { await navigator.clipboard.writeText(wallet.address); copied.textContent = T.copied; }, { look: "plain" }), copied, hint(T.onlyUsdc),
      last !== undefined && labelled(T.lastSent, T.lastSentText(dollars(BigInt(last.amount)), getAddress(last.recipient))),
      keysOf(owners, wallet), hint(`${T.passkeyIs} ${T.keysHint}`), !isWhole(owners, wallet.address, wallet.way) && p(T.noWayBack),
      words && wordsAsked()[wallet.address] !== "right" && mark(false, T.notChecked),
      button("send-out", T.sendOut, () => sendForm(wallet, has)),
      words && button("check-words", T.checkMine, () => checkMine(wallet, has), { look: "plain" }),
      words && button("add-device", T.oneMore, () => addDevice(wallet), { look: "plain" }),
      button("recover", T.lostPhone, () => recover(nobody, home, undefined, balance), { look: "quiet" }),
      button("other", T.openOther, () => chooser(nobody, undefined, balance, { back: home }), { look: "quiet" }));
  } catch (err) {
    show(T.homeTitle, problem(asFailure(err).code), button("retry", T.again, () => balance(wallet)));
  }
}

/** Are these the words of this wallet? It opens nothing and changes nothing. `has`: what is in it, because a wrong paper means something else when there is money. */
function checkMine(wallet: Wallet, has: bigint): void {
  const { field, row } = wordsField(T.type);
  const advice = (units: bigint) => (units === 0n ? T.wrongEmpty : T.wrongMoney);
  const ifPaper = el("p", {});
  const back = (look: "main" | "quiet") => button("close", T.sentHome, home, { look });
  show(T.checkMine, p(T.checkMineText), row, button("words-check", T.checkThem, async () => {
    ifPaper.textContent = "";
    const at = walletAddress(keyFromWords(field.value).address);
    if (isAddressEqual(at, wallet.address)) {
      // Somebody with a key can have taken them off since this page was drawn.
      if (!countKeys(await readKeys(client, wallet), at).starter) return show(T.checkMine, p(T.noWayBack), back("main"));
      noteWords(at, "right");
      return show(T.wordsRight, p(T.wordsRightText), back("main"));
    }
    // Whoever has two wallets has two papers. When that can't be read, it is only said that they aren't this one's.
    const another = countKeys((await readOwners(client, at).catch(() => null)) ?? [], at).starter;
    const units = await readBalance(client, wallet.address).catch(() => has);
    show(T.wordsWrong, p(another ? T.wordsOther : T.wordsLook), another && address(at), p(advice(units)),
      button("words-again", T.again, () => checkMine(wallet, units)), back("quiet"));
  }, { onFailure(f) { if (f.code === "words_typo") ifPaper.textContent = `${T.paperWrong} ${advice(has)}`; return false; } }), ifPaper, back("quiet"));
}

/** Before the first money: a wallet with 12 words that nobody was asked about in this browser. They aren't typed here, in a window that a page opened (SECURITY.md, "A window swapped for another"). */
function askForWords(asker: Asker, wallet: Wallet, next: () => Promise<void> | void): void {
  show(T.paperTitle, p(T.paper), p(T.paperWhere(location.host)), button("words-later", T.next, () => { noteWords(wallet.address, "later"); return next(); }), cancel(asker));
}

/** What was typed, in dollars. Left as it was filled in with everything there is, it is everything, to the last fraction of a cent. */
const allOr = (all: bigint, typed: string): bigint => (typed === cents(all) ? all : parseAmount(typed));

function sendForm(wallet: Wallet, has: bigint): void {
  const to = input("send-to", T.sendWhere);
  const amount = input("send-amount", T.amount, { inputmode: "decimal" });
  const written = el("p", { class: "hint", role: "status" });
  to.field.addEventListener("input", () => { written.textContent = hasNoCapitals(to.field.value) ? T.noCapitals : isAllCapitals(to.field.value) ? T.allCapitals : ""; });
  show(T.sendOut, to.row, written, hint(T.sendHint), amount.row,
    button("all", T.all, () => { amount.field.value = cents(has); }, { look: "plain" }),
    button("review", T.review, () => {
      const wanted: MoneyAction = { kind: "send", recipient: parseRecipient(to.field.value), amount: allOr(has, amount.field.value) };
      const go = (): Promise<void> => lookBack(nobody, () => money(nobody, wallet, wanted, null, go));
      return go();
    }),
    button("cancel", T.cancel, home, { look: "quiet" }));
}

// ── Start ──────────────────────────────────────────────────────────────────
// The browser's Back or Forward can bring this page back from memory as it was left, with its Approve button and its old figures, for something that
// was paid or cancelled in another window meanwhile. `no-store` asks browsers not to keep it, and not all have to listen. So it starts anew, as when it is loaded again.
addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  busy(T.homeTitle);
  location.reload();
});

type Moves = Extract<Request, { type: "pay" | "send" | "collect" }>;
const moves = (r: Request): r is Moves => r.type === "pay" || r.type === "send" || r.type === "collect";
/**
 * For which requests for this payment a no holds, and whether this browser knows of all of them, so that the page needn't wait for its node's list. It does when it has a note of each,
 * and none can have sent it without a record (`knowsAll`); when what is on the disk could be read (`disk.read`); and when it has forgotten nothing (`known`: `knewBefore`).
 * That the no covers the newest request there is, only the page can tell (`notSent` in walletTrips.ts).
 */
function noFor(asked: Extract<Request, { type: "pay" }>, known: boolean | null): { upTo?: number; all?: true } {
  if (!asked.nth) return {};
  const upTo = noUpTo(localStorage, asked);
  return { upTo, ...(known !== false && disk.read && knowsAll(localStorage, asked, upTo) ? { all: true } : {}) };
}
/** Earlier ones that the member was told here went, for as long as this window is open: a request can start over in it. */
const toldWent = new Map<string, SentRecord>();
/** So many of them the page is told of at a time: in one tab they travel in an address. */
const MOST_NEWS = 20;
/** For a page that asks about one wallet: it hears of no other. */
const newsOf = (them: Iterable<SentRecord>, wallet: Address): { went?: Went[] } => {
  const went = [...them].filter((r) => (r.ref ?? r.id) && isAddressEqual(r.sender, wallet)).slice(-MOST_NEWS).map((r) => ({ ref: (r.ref ?? r.id)!, ...(r.txHash ? { txHash: r.txHash } : {}) }));
  return went.length ? { went } : {};
};
async function handle(request: Request, from: Asker): Promise<void> {
  if (moves(request)) {
    busy(T.homeTitle);
    disk = await openDisk(localStorage);
  }
  // Has this very request been open here before? Safari posts it again when the page is loaded again. The browser keeps `took` with the page's place in its history, and not with
  // this site's data, so that is still known when the data was cleared.
  const earlier = moves(request) && (stillKnown(localStorage, request) || (history.state as { took?: string } | null)?.took === request.id);
  // Then this request itself can have sent it, and when that isn't known here, no "no" of this page is an answer about it.
  let lost = earlier && !(disk.read && isSureOf(localStorage, request));
  // Before it takes this one up: did this browser know of it?
  const asBefore = moves(request) ? askedBefore(localStorage, request, disk.read) : null;
  // And does it still, whenever a "no" is said? Its data can be cleared while this window is open, with what another window sent.
  let taken = false;
  const knewBefore = () => (lost || (taken && moves(request) && !stillKnown(localStorage, request)) ? false : asBefore);
  // On screen a request in between that this browser has no note of counts as well. The page hears only of what it can't work out by itself.
  const missed = moves(request) && missesOne(localStorage, request);
  const seenBefore = () => (missed ? false : knewBefore());
  const before = () => (moves(request) ? findSent(localStorage, request satisfies Asked | AskedIn) : undefined);
  const asker: Asker = {
    ...from,
    told(them) {
      if (!moves(request)) return;
      for (const r of them) toldWent.set(r.hash, r);
      const news = newsOf(them, request.address);
      if (from.live && news.went) void from.answer({ type: "went", ...news });
    },
    // Another tab can send this very payment or send while it is open here. Then it is neither cancelled nor failed, whatever
    // happened here. And if none has, none may any more once the page has heard that nothing was sent.
    answer(a) {
      // In one tab nothing goes back before the end, so it goes with that.
      const reply = (is: Answer) => from.answer(from.live || !moves(request) ? is : { ...is, ...newsOf(toldWent.values(), request.address) });
      if ((a.type !== "cancelled" && a.type !== "failed") || !moves(request)) return reply(a);
      return takeBack(localStorage, request satisfies Asked | AskedIn).then((it) => {
        sayAgain(); // no other window sends it any more
        const known = knewBefore();
        const says = it ? answerFor(it) : a;
        const isNo = says.type === "cancelled" || says.type === "failed";
        if (isNo && lost) return reply({ type: "unsure", noMemory: true });
        return reply(asFarAsKnown(isNo && request.type === "pay" ? { ...says, ...noFor(request, known) } : says, known));
      });
    },
  };
  speak(moves(request) ? sayFor(request, seenBefore) : undefined);
  await attempt(asker, async () => {
    // First of all, so that a "no" said anywhere from here on holds for this window too.
    const good = !moves(request) || (await takeUp(localStorage, request, disk.writes && !lost));
    taken = true;
    if (moves(request)) history.replaceState({ took: request.id }, "");
    if (request.type === "link") payWith(undefined);
    // Our server knows too: wherever this request was open before, and prepared something, its ticket was used by another page.
    else payWith(request.ticket, request.noTicket, () => { if (earlier || !moves(request)) return; lost = true; void notSureOf(localStorage, request); });
    const asked = before();
    if (asker.live && asked) asker.answer({ type: "sending", userOpHash: asked.hash });
    // Not when it may have gone by this very request: a page that sees this window closed after that word goes by it.
    else if (asker.live && moves(request) && !lost) asker.answer({ type: "unsent" });
    await lookBack(asker, () => {
      if (before()) return handle(request, from); // sent from another tab while this one looked
      if (!good) throw new Failure("withdrawn");
      // Taken up by a page loaded before, when the disk still took a record.
      if (moves(request) && isSureOf(localStorage, request) && !disk.writes) throw new Failure("not_noted");
      if (request.type === "pay") assertNewRef(localStorage, request.tradeRef);
      const use: Then = async (w) => {
        if (request.type === "link") return link(asker, w, request.message, request.linked);
        if (request.type === "open") {
          await assertWhole(client, w);
          // The node's page says "opens on this device" to an answer with the address it asked about.
          if (request.address && w.signer.type === "webAuthn" && w.signer.away) return openedElsewhere(asker, w, use);
          const answer: Answer = { type: "wallet", address: w.address };
          const go = () => {
            // With none linked yet, the node asks for the link next, here in this window: nothing to close in between.
            if (asker.live && !request.address) return show(T.almostTitle, el("p", { role: "status" }, T.almost)), asker.answer(answer);
            return asker.live ? finish(asker, answer, T.readyTitle, labelled(T.address, address(w.address))) : leave(asker, answer);
          };
          return !request.address && w.way === "words" && !wordsAsked()[w.address] ? askForWords(asker, w, go) : go();
        }
        if (request.type === "collect") {
          // Before MetaMask is asked to sign anything for a wallet that BitCorn won't pay for.
          if (!hasTicket()) throw new Failure(noTicket());
          return bringOver(asker, w, request, () => handle(request, from), seenBefore);
        }
        const { recipient, amount } = request;
        return money(asker, w, request.type === "pay" ? { kind: "pay", recipient, amount: BigInt(amount), tradeRef: request.tradeRef } : { kind: "send", recipient, amount: BigInt(amount) },
          request, () => handle(request, from), { before: seenBefore, ...(request.type === "pay" ? { alike: request.alike } : {}) });
      };
      return withWallet(asker, request.address, use, request.type === "open" && request.address !== undefined);
    }, asked, request.id);
  });
}

function named(page: string): void {
  document.querySelector("#asker")!.textContent = T.asked(page);
}

try {
  if (!window.isSecureContext || !window.PublicKeyCredential) throw new Failure("no_passkeys_here");
  document.querySelector("#test-banner")!.textContent = MAINNET_ON ? "" : T.testBanner;
  const posted = document.querySelector<HTMLMetaElement>("meta[name=ask]");
  const tab = posted && fromTab(posted.content);
  // In most browsers loading this page again then opens the wallet itself. Safari's engine posts the same request again: see `earlier` in `handle`.
  if (posted) history.replaceState(history.state, "", "/");
  if (tab) {
    named(tab.origin);
    void handle(tab.request, { page: tab.origin, live: false, answer: (a) => location.replace(tab.answerUrl(a)) });
  } else if (window.opener) {
    // One request at a time: until it is answered nothing else can take the screen.
    let current: string | null = null;
    const channel = createChannel(window.opener, named, (request, page) => {
      // The same one again, once it has been answered, is the page asking what became of it: what this browser wrote down keeps it from going twice.
      if (request.id === current) return;
      if (current) return channel.answer(request.id, { type: "busy" });
      current = request.id;
      void handle(request, {
        page, live: true,
        answer(a) {
          if (a.type !== "sending" && a.type !== "unsent" && a.type !== "went" && current === request.id) current = null;
          channel.answer(request.id, a);
        },
      });
    });
    const alone = () => { window.removeEventListener("message", channel.receive); speak(); return onItsOwn(); };
    window.addEventListener("message", channel.receive);
    show(T.waitingTitle, p(T.waiting), button("open-here", T.openHere, alone, { look: "quiet", slow: true }));
  } else void onItsOwn();
} catch (err) {
  const f = asFailure(err);
  report(f);
  show(T.homeTitle, problem(f.code));
}
