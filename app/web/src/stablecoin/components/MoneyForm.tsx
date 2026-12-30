// Pay somebody, or move money out, from the BitCorn wallet: who or where, how much,
// and then the wallet's own window. MetaMask's way is SettlementForm.tsx.
//
// There is no check screen here. MetaMask needs one because it can't show who is
// being paid; the BitCorn wallet shows the amount, the fee and the full address
// itself, on a page that nothing on the member's network can alter, and nothing
// moves before the member approves it there.
//
// The checks before a payment (useBitcornSettle.ts: sanctions first, failing
// closed) run while the member types the amount, because the wallet has to be
// opened by the tap itself: browsers block a window opened later.
//
// A NAME GOES WITH ITS ADDRESS FROM THE TAP ON. The names are on the node, where any
// device on the farm's network can change them. The wallet compares the name it is
// given with what this browser paid under it before, so it has to be given the one
// the member tapped, not the one the node has by the time they are done typing.
//
// A BILL THAT ANOTHER WALLET PAID, OR MAY HAVE, ISN'T PAID HERE until the member says
// that it didn't go, or that this is another one (twoWallets.ts). This wallet can't know of it.
// One that this same wallet paid, in another browser perhaps, is only told of, here and to the wallet's window.

import { useEffect, useReducer, useRef, useState } from "react";
import { getAddress } from "viem";
import type { SubscriptionStatus } from "../../api/client";
import { cleanName, nameKey } from "../../bitcorn-wallet/src/names.ts";
import { hasNoCapitals, hasTypo, isAllCapitals, shortAddress, TYPO, typedAddress, withCapitals } from "../address";
import { AMOUNT_TYPED, billFor, mostTheyCanGet, toDeliver } from "../amountTyped";
import type { ContractStateResponse, SettlementRow, SyncCursorResponse } from "../client";
import { dollars, feeInDollars, formatFeeRatePct, formatUsdc, formatUsdcExact, formatUsdcGrouped, isWholeCents, parseUsdcAmount, withoutThousandsCommas } from "../contract";
import { whoToOffer, type PaidPerson } from "../payments";
import type { PendingEntry } from "../pendingStore";
import { isAddressLike } from "../submitGuard";
import { newTradeRef } from "../tradeRef";
import { elsewhere, heldByMetaMask, heldElsewhere, lastAt, LOOKED, paidBefore } from "../twoWallets";
import { aboutThisTry, saidNo, saidYes, tryToLookFor, unclearTries } from "../unclearTries";
import { useBackSteps } from "../useBackSteps";
import { BUSY, useBitcornSettle } from "../useBitcornSettle";
import { dayAndTime, onDay } from "../useBlockTimes";
import type { BitcornWallet } from "../useBitcornWallet";
import type { Names } from "../useNames";
import { useUnclearTries } from "../useUnclearTries";
import { DEFAULT_CHAIN } from "../wagmi";
import { isLive } from "../walletTrips";
import AddressInFours from "./AddressInFours";
import EarlierTry, { nameOf, OthersNotRead, PaidBefore, PaidElsewhere } from "./EarlierTry";
import SupportText from "./SupportText";
import { Icon, Tick } from "../../components/icons";

/** The checks wait until the member has stopped typing. */
const TYPING_MS = 400;
/** Where USDC has to be sent on. */
export const BASE = DEFAULT_CHAIN.id === 8453 ? "the Base network" : "the Base Sepolia test network";
/** Nor is an amount called wrong that is still being typed: "1,8" on the way to "1,850". */
const DONE_TYPING_MS = 900;
const NOT_AN_AMOUNT = "That isn't an amount. Use numbers, like 1850 or 1850.50.";

/** The last amount, as the next screen asks for it: what they got, or what left, with the fee in it. */
const lastTime = ({ lastGot, lastUnits, lastBlock }: PaidPerson, timeOf: Props["timeOf"]): string =>
  `Last time ${AMOUNT_TYPED === "what_they_get" ? `they got ${dollars(lastGot)}` : `you paid ${dollars(lastUnits)}`}${onDay(timeOf(lastBlock))}`;

/** Whom, as the member picked them. `name`: what they saw there; null for an address alone; undefined while the names haven't been read. */
export interface Who { address: string; name: string | null | undefined }

interface Props {
  /** Money out to the member's own place: no fee, and not a payment through BitCorn. */
  out: boolean;
  contractState: ContractStateResponse | null;
  cursor: SyncCursorResponse | null;
  memberPubkey: string;
  walletAddress: string;
  subscriptionStatus: SubscriptionStatus | null;
  /** What they have, with what has just left taken off, or null. */
  balanceUnits: bigint | null;
  /** The same as the network says right now, or null when it can't be asked. */
  readBalance: () => Promise<bigint | null>;
  /** When a block was made, or undefined. */
  timeOf: (block: number) => number | undefined;
  /** Moves out to these addresses, in small letters, that may have gone. */
  movesInDoubt: { address: string | null; units: string | null }[];
  people: PaidPerson[];
  /** The linked wallet's payments that the node has read, or null when it doesn't give them. */
  rows: readonly SettlementRow[] | null;
  pending: PendingEntry[];
  names: Names;
  /** Whom to pay, when a payment's "Pay again" was tapped. */
  to: Who | null;
  disabled: boolean;
  bitcorn: BitcornWallet;
  onClose: () => void;
  onAddMoney: () => void;
}

/** What they typed of how much. */
interface Bill {
  amount: string;
  setAmount: (amount: string) => void;
  note: string | null;
  setNote: (note: string | null) => void;
  all: bigint | null;
  setAll: (all: bigint) => void;
}

export default function MoneyForm(props: Props) {
  const { out, names, people, bitcorn, timeOf, onClose } = props;
  const [to, setTo] = useState(props.to);
  const [typed, setTyped] = useState("");
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Kept here, so that a look back at who it is for doesn't lose them.
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState<string | null>(null);
  /** Everything there is, when they asked for that and haven't changed it: the box shows it in cents. */
  const [all, setAll] = useState<bigint | null>(null);
  const bill: Bill = { amount, setAmount, note, setNote, all, setAll };

  // The browser's Back: from how much to who, and from there out of the form. Opened by "Pay again", the form starts at how much.
  const startsAtAmount = useRef(to !== null);
  if (to === null) startsAtAmount.current = false;
  useBackSteps(to !== null && !startsAtAmount.current ? 2 : 1, (step) => {
    if (step === 0) onClose();
    else setTo(null);
    return true;
  });

  // Each screen replaces the control just used: focus goes to its title.
  const rootRef = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else rootRef.current?.querySelector<HTMLElement>("[data-task-title]")?.focus();
  }, [to]);

  if (to !== null) return <div ref={rootRef}><HowMuch {...props} {...bill} to={to} bitcorn={bitcorn} onBack={() => setTo(null)} /></div>;

  const pasted = typedAddress(typed);
  const isAddress = isAddressLike(pasted);
  const looksLikeOne = /^0x/i.test(pasted);
  const known = isAddress ? names.of(pasted) : null;
  const everyone = whoToOffer(out, names.list, people);
  const choices = everyone.filter((c) => looksLikeOne || typed.trim() === "" || (c.name !== null && nameKey(c.name).includes(nameKey(typed))));

  async function next(e: React.FormEvent) {
    e.preventDefault();
    if (!isAddress) {
      if (!looksLikeOne && choices.length === 1) return setTo({ address: choices[0].address, name: choices[0].name });
      if (!looksLikeOne && choices.length > 1) return setProblem("More than one name matches. Tap the one you want.");
      return setProblem(looksLikeOne ? "That isn't a full address. It starts with 0x and has 42 characters." : out ? "Paste the address of the place. It starts with 0x." : "Nobody has that name here yet. Paste their address: it starts with 0x.");
    }
    if (hasTypo(pasted)) return setProblem(TYPO);
    let as = names.loaded ? known : undefined;
    // One that can't be a name is refused with the reason, and never just left out.
    if (name.trim() !== "" && (known === null || cleanName(name) !== known)) {
      setSaving(true);
      const wrong = await names.save(pasted, name, out);
      setSaving(false);
      if (wrong) return setProblem(wrong);
      as = cleanName(name);
    }
    setTo({ address: pasted, name: as });
  }

  return (
    <div ref={rootRef}>
      <form className="stablecoin-form sc-task" onSubmit={(e) => void next(e)}>
        <div className="task-h">
          <h2 tabIndex={-1} data-task-title>{out ? "Where to?" : "Who are you paying?"}</h2>
          <button type="button" className="txt" onClick={onClose}>Close</button>
        </div>
        <div className="f">
          <label htmlFor="sc-who">{everyone.length > 0 ? "Type a name or paste an address" : out ? "The address to move it to" : "Their address"}</label>
          <input
            id="sc-who" className="in-box" spellCheck={false} autoComplete="off" autoCapitalize="off" value={typed}
            placeholder={everyone.length > 0 ? "" : "Paste it here. It starts with 0x"}
            onChange={(e) => { setTyped(e.target.value); setProblem(null); }}
          />
          {!isAddress && (out ? (
            <div className="hint">For Coinbase: open your Coinbase account, choose to receive USDC on {BASE}, and copy the address it shows.</div>
          ) : (
            everyone.length === 0 && typed === "" && <div className="hint">They find it in BitCorn under “Get paid”, and can send it to you.</div>
          ))}
        </div>
        {isAddress && (hasNoCapitals(pasted) || isAllCapitals(pasted)) && (
          <div className="hint" data-no-capitals>
            This address came {hasNoCapitals(pasted) ? "without capital letters" : "all in capital letters"}, so we can't spot a wrong letter in it. {out ? "Check it against the one that place gives you." : "Call them and have them read it to you."}
          </div>
        )}
        {isAddress && (known !== null ? (
          <div className="mark"><i aria-hidden><Tick /></i><span>That's {known}.</span></div>
        ) : (
          <div className="f">
            <label htmlFor="sc-name"><span>{out ? "Name this place" : "What do you call them?"} <span className="quiet">optional</span></span></label>
            <input id="sc-name" className="in-box" autoComplete="off" maxLength={40} placeholder={out ? "My Coinbase account" : "Dave's Elevator"} value={name} onChange={(e) => { setName(e.target.value); setProblem(null); }} />
            <div className="hint">Next time you just pick the name.</div>
          </div>
        ))}
        {problem && <Problem>{problem}</Problem>}
        {typed.trim() !== "" && (
          <div className="acts"><button type="submit" className="btn btn-primary btn-lg wide-ph" disabled={saving}>Next</button></div>
        )}
        {choices.length > 0 && !isAddress && (
          <ul className="who">
            {choices.map((c) => (
              <li key={c.address}>
                <button type="button" onClick={() => setTo({ address: c.address, name: c.name })}>
                  <span className={c.name ? "t" : "t ident"}>{c.name ?? shortAddress(withCapitals(c.address))}</span>
                  <span className="s">{c.name && <span className="ident">{shortAddress(withCapitals(c.address))}</span>}{c.paid && <span>{lastTime(c.paid, timeOf)}</span>}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </form>
    </div>
  );
}

function HowMuch({ out, to: who, contractState, cursor, memberPubkey, walletAddress, subscriptionStatus, balanceUnits, readBalance, timeOf, movesInDoubt, people, rows, pending, names, disabled, bitcorn, onClose, onAddMoney, onBack, amount, setAmount, note, setNote, all, setAll }: Props & Bill & { to: Who; onBack: () => void }) {
  const to = who.address;
  const [problem, setProblem] = useState<string | null>(null);
  // The name they picked, and none that this address has got since. Opened before the names were read, the first one they see.
  const now = names.loaded ? names.of(to) : undefined;
  const picked = useRef(who.name);
  if (picked.current === undefined) picked.current = now;
  const name = picked.current ?? null;
  const changed = now !== undefined && now !== name;

  const feeBps = contractState?.current_fee_bps ?? null;
  const typed = parseUsdcAmount(withoutThousandsCommas(amount.replace(/^\s*\$/, "")));
  // A payment is in whole cents: then every figure they agree to is one.
  const bill = !out && typed !== null && typed > 0n && isWholeCents(typed) && feeBps !== null ? billFor(typed, feeBps) : null;
  const units = out ? (all !== null && amount === formatUsdc(all) ? all : typed) : bill?.pays ?? null;
  const plain = units === null ? "" : formatUsdcExact(units);
  const [stopped, setStopped] = useState(false);
  useEffect(() => {
    setStopped(false);
    const id = setTimeout(() => setStopped(true), DONE_TYPING_MS);
    return () => clearTimeout(id);
  }, [amount]);
  const notAnAmount = stopped && amount.trim() !== "" && (typed === null || (!out && !isWholeCents(typed)));

  const settle = useBitcornSettle({
    bitcorn, onAsked: onClose, memberPubkey, registeredWalletAddress: walletAddress, subscriptionStatus,
    routerAddress: contractState?.settlement_router_address as `0x${string}` | undefined,
    isPaused: contractState?.is_paused ?? false, railLoopHasRun: (cursor?.last_attempt_at ?? 0) > 0, onSubmitted: () => {}, recipientName: name,
  });
  const latest = useRef(settle);
  latest.current = settle;
  useEffect(() => {
    if (out) return;
    latest.current.clear();
    if (units === null || units === 0n || disabled) return;
    const id = setTimeout(() => latest.current.atCheckScreen({ recipient: to, amount: plain }), TYPING_MS);
    return () => clearTimeout(id);
    // The fee state too: the node reads it again every minute while this page is open, and may only just have it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [out, to, plain, disabled, contractState?.settlement_router_address, contractState?.is_paused]);

  // All of it, to the last digit: as the network says now, and only when it can't be asked as this page knows it.
  const [asLastSeen, setAsLastSeen] = useState(false);
  async function allOfIt() {
    setProblem(null);
    const says = await readBalance();
    const has = says ?? balanceUnits ?? 0n;
    setAll(has);
    setAsLastSeen(says === null);
    setAmount(formatUsdc(has));
  }

  // One that MetaMask was asked for and that may have paid this very bill.
  const tries = useUnclearTries(memberPubkey);
  const [answered, setAnswered] = useState<string | null>(null);
  const [, drawAgain] = useReducer((n: number) => n + 1, 0);
  /** What the member has said is for something else, or that they have looked themselves (LOOKED), since this was opened and for this bill alone: on this form a note is rare, so nothing would tell the next bill from this one. */
  const [others, setOthers] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => { setAnswered(null); setOthers(new Set()); }, [amount, note]);
  const isAnother = (...these: string[]) => { setAnswered(null); setOthers((was) => new Set([...was, ...these])); };
  const thisBill = { recipient: to, units: units ?? 0n };
  const isBill = !out && units !== null && units > 0n;
  const byMetaMask = isBill ? heldByMetaMask(tries, thisBill, others) : [];
  // And one that went, or that another BitCorn wallet was asked for.
  const known = elsewhere({ asked: bitcorn.inDoubt, went: bitcorn.went, moves: bitcorn.moves, pending }, walletAddress);
  const byAnother = isBill ? heldElsewhere(known, thisBill, others)?.on : undefined;
  const notRead = isBill && !byAnother && !bitcorn.others.read && !others.has(LOOKED);
  const held = byAnother || notRead ? undefined : byMetaMask[0];
  // And this wallet itself, from any browser. That is only told of.
  const already = isBill ? paidBefore({ rows: rows ?? [], pending, moves: bitcorn.moves, timeOf }, thisBill, walletAddress) : [];
  const otherTries = held !== undefined && byMetaMask.some((t) => t.ref !== held.ref);

  // One payment, one reference: the same for as long as it is the same payment.
  const refFor = useRef<{ payment: string; tradeRef: `0x${string}` } | null>(null);
  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (disabled || changed) return;
    if (units === null || units === 0n) return setProblem(NOT_AN_AMOUNT);
    if (out) {
      const has = all !== null && (balanceUnits === null || all > balanceUnits) ? all : balanceUnits;
      if (has !== null && units > has) return setProblem(`You have ${dollars(has)}. Nothing was sent.`);
      const asked = bitcorn.start({ type: "send", address: walletAddress as `0x${string}`, recipient: to.trim() as `0x${string}`, amount: units.toString(), ...(name ? { name } : {}) });
      return asked ? onClose() : setProblem(BUSY);
    }
    // Read once more: another tab may have asked MetaMask, or been told, since this was drawn. The warning then takes the button's place.
    if (byAnother || notRead || heldByMetaMask(unclearTries(memberPubkey), thisBill, others).length > 0) return drawAgain();
    if (!settle.ready) return;
    const payment = `${to.toLowerCase()} ${units}`;
    if (refFor.current?.payment !== payment) refFor.current = { payment, tradeRef: newTradeRef() };
    // For the wallet's window, which knows of this browser's own only. What was moved out it knows by itself.
    const alike = already.find((p) => !p.moved && lastAt(p) !== null);
    void settle.submit({ recipient: to, amount: plain, reference: note ?? "", walletFeeShown: false, tradeRef: refFor.current.tradeRef, ...(alike ? { alike: { amount: String(alike.units), at: lastAt(alike)!, read: alike.state === "went" } } : {}) });
  }

  // It was open on something else when they tapped, and isn't any more.
  const free = !isLive(bitcorn.trip);
  const refused = settle.step.kind === "error" && !(free && settle.step.message === BUSY) ? settle.step : null;
  const same = (address: string) => address.toLowerCase() === to.trim().toLowerCase();
  const before = out ? undefined : people.find((p) => same(p.address));
  const maybeSent = bitcorn.inDoubt.find((p) => same(p.recipient_address));
  const maybeMoved = movesInDoubt.find((m) => m.address !== null && same(m.address));
  const onItsWay = pending.find((p) => p.status === "submitted" && !p.onNode && same(p.recipient_address));
  // Why paying is off, in the order that matters to the member.
  const off = disabled
    ? "This page can't reach your node, so sending is off. What you typed is kept."
    : out ? null
    : contractState?.is_paused
    ? "Payments are paused for everyone right now. Try again later."
    : !contractState
    ? "We can't read BitCorn's fee right now. Try again in a minute."
    : null;
  /** To the same address in the last day, whatever the amount, and whatever the member has said of it. */
  const triedLately = out || held ? undefined : tryToLookFor(tries.filter((t) => same(t.recipient)), null);
  /** While one may have gone, by whichever wallet, no sentence here may say that nothing was sent: only that this try sent nothing. */
  const mayHaveGone = tries.length + bitcorn.inDoubt.length + bitcorn.movesInDoubt.length > 0 || !bitcorn.others.read;
  const say = (message: string) => (mayHaveGone ? aboutThisTry(message) : message);
  const ready = off === null && !changed && !held && !byAnother && !notRead && units !== null && units > 0n && (out || (settle.ready && bill !== null));
  const checking = !out && off === null && !changed && units !== null && units > 0n && settle.step.kind !== "error" && (!settle.ready || (notRead && bitcorn.others.fails === 0));
  /** Only the fee is missing: what they typed fits in what they have, and the total doesn't. */
  const feeShort = bill && feeBps !== null && typed !== null && balanceUnits !== null && typed <= balanceUnits && bill.pays > balanceUnits
    ? { pays: bill.pays, has: balanceUnits, most: mostTheyCanGet(balanceUnits, feeBps) } : null;
  /** What to type so that they get as much as is typed now. */
  const inFull = bill && AMOUNT_TYPED === "what_you_pay" && bill.fee > 0n && feeBps !== null ? toDeliver(bill.pays, feeBps) : null;

  return (
    <form className="stablecoin-form sc-task" onSubmit={submit}>
      <div className="task-h">
        <h2 tabIndex={-1} data-task-title>{out ? "Move money out" : name ? `Pay ${name}` : "Pay"}</h2>
        <button type="button" className="txt" onClick={onBack}>Back</button>
      </div>
      <div className="f">
        <div className="lab">To</div>
        <div className="addrbox">
          {name && <div className="who-name">{name}</div>}
          {/* In the same capitals as the wallet shows it: the member may compare the two. */}
          <AddressInFours address={getAddress(to)} label={out ? "Moving to" : "Paying"} />
        </div>
      </div>
      {changed && (
        <div className="alert-in amber" role="alert" data-name-changed>
          <i aria-hidden><Icon name="warn" /></i>
          <div>
            <strong>{name ? `“${name}” changed on your node while this was open` : `This address was named “${now}” on your node while this was open`}</strong>
            {say("Nothing was sent.")} Something on your network may have changed it. Go back and pick again, and check the address {out ? "against the one that place gives you" : "with them, by phone or in person"}.
            <br />
            <button type="button" className="btn btn-outline" onClick={onBack}>Go back</button>
          </div>
        </div>
      )}
      {maybeMoved && <Problem>{maybeMoved.units === null ? "Money" : `The ${dollars(BigInt(maybeMoved.units))}`} you moved to this address before may have gone already. Check that one in your list of payments before you move it again.</Problem>}
      {maybeSent && <Problem>A payment of {dollars(BigInt(maybeSent.amount_units_raw))} to this address may already have been sent. Look for it in your payments before you pay again.</Problem>}
      {triedLately && <Problem>You tried to send {dollars(BigInt(triedLately.units))} to this address with MetaMask, and it may have gone. Look in MetaMask before you pay the same thing again.</Problem>}
      {onItsWay && !byAnother && <Problem>You sent {dollars(BigInt(onItsWay.amount_units_raw))} to this address with MetaMask, {dayAndTime(onItsWay.submitted_at)}.</Problem>}
      <div className="f">
        <label htmlFor="sc-amount">
          <span>{!out && AMOUNT_TYPED === "what_they_get" ? "How much should they get?" : "How much?"}</span>
          {balanceUnits !== null && <span className="quiet">You have {dollars(balanceUnits)}</span>}
        </label>
        <div className="amt-in">
          <span aria-hidden className="cur">$</span>
          <input id="sc-amount" className="in-box" inputMode="decimal" autoComplete="off" placeholder="0.00" value={amount} onChange={(e) => { setAmount(e.target.value); setProblem(null); setAsLastSeen(false); }} />
        </div>
        {before && amount.trim() === "" && <div className="hint">{lastTime(before, timeOf)}.</div>}
        {out && balanceUnits !== null && <div><button type="button" className="txt" onClick={() => void allOfIt()}>All of it</button></div>}
        {out && units !== null && units === all && !isWholeCents(units) && <div className="hint">That is exactly {formatUsdcGrouped(units)} USDC.</div>}
        {notAnAmount && !problem && <Problem>{NOT_AN_AMOUNT}</Problem>}
        {asLastSeen && <div className="hint">We can't reach the network, so this is what your node last saw. Anything that came in since stays in your wallet.</div>}
      </div>
      {bill && feeBps !== null && (
        <div className="two">
          <Row label="You pay">{dollars(bill.pays)}</Row>
          <Row label={`BitCorn's fee (${formatFeeRatePct(feeBps)}%)`} small>{feeInDollars(bill.fee)}</Row>
          <Row label="They get">{dollars(bill.gets)}</Row>
        </div>
      )}
      {bill && inFull !== null && (
        <p className="hint" data-in-full>They get {feeInDollars(bill.fee)} less than you pay. To pay a bill of {dollars(bill.pays)} in full, enter {dollars(inFull)}.</p>
      )}
      {!out && (note === null ? (
        <div><button type="button" className="txt" onClick={() => setNote("")}>Add a note</button></div>
      ) : (
        <div className="f">
          <label htmlFor="sc-note">Note</label>
          <input id="sc-note" className="in-box" value={note} onChange={(e) => setNote(e.target.value)} maxLength={120} autoComplete="off" />
          <div className="hint">Only you see it. It stays on your node.</div>
        </div>
      ))}
      {answered && <Problem>{answered}</Problem>}
      {byAnother && <PaidElsewhere key={byAnother.map((p) => p.key).join()} on="bitcorn" payments={byAnother} justRefused={false} othersHold={false} onLook={onClose} onSaidAnother={() => isAnother(...byAnother.map((p) => p.key))} />}
      {notRead && bitcorn.others.fails > 0 && <OthersNotRead others={bitcorn.others} on="bitcorn" justRefused={false} onTryAgain={bitcorn.readOthers} onSaidNotPaid={() => isAnother(LOOKED)} />}
      {held && (
        <EarlierTry
          key={`${held.id} ${answered}`} on="bitcorn" tried={held} hold={{ kind: "other_wallet", on: held }} linkedWallet={walletAddress} walletName="MetaMask"
          justRefused={false} justEnded={false} otherNote={held.note !== (note ?? "").trim()} othersHold={otherTries}
          onSaidYes={() => { setAnswered(`Noted: the payment of ${nameOf(held, "bitcorn")} went. If you pay it here too, you pay a second time.`); saidYes(memberPubkey, held.ref); }}
          onSaidNo={() => { setAnswered(held.ended_at === undefined || otherTries ? null : "Noted. You can pay it here now. If the first one did go, you pay twice."); saidNo(memberPubkey, held.ref); }}
          onSaidAnother={() => isAnother(held.ref)}
        />
      )}
      {already.length > 0 && <PaidBefore payments={already} />}
      {isBill && rows === null && !disabled && <Problem>We can't read your earlier payments right now, so we can't tell if you've paid this already.</Problem>}
      {off && <Problem>{off}</Problem>}
      {problem && !(free && problem === BUSY) && <Problem>{say(problem)}</Problem>}
      {refused && (
        <div className="alert-in red" role="alert">
          <i aria-hidden><Icon name="stop" /></i>
          <div><SupportText message={say(refused.fix !== "add_usdc" ? refused.message
            : feeShort ? `With BitCorn's fee this comes to ${dollars(feeShort.pays)}, and you have ${dollars(feeShort.has)}. Nothing was sent.${feeShort.most > 0n ? ` The most they can get is ${dollars(feeShort.most)}.` : ""}`
            : "You don't have that much. Nothing was sent. Pay less, or add money first.")} /></div>
        </div>
      )}
      <div className="acts">
        {refused?.fix === "change_address"
          ? <button type="button" className="btn btn-primary btn-lg wide-ph" onClick={onBack}>Change the address</button>
          // The same check anew, which still has to pass. The wallet opens only by a later tap on Pay.
          : refused?.fix === "try_again"
          ? <button key="again" type="button" className="btn btn-primary btn-lg wide-ph" onClick={() => { settle.clear(); void settle.atCheckScreen({ recipient: to, amount: plain }); }}>Try again</button>
          : <button type="submit" className="btn btn-primary btn-lg wide-ph" disabled={!ready} data-ready={ready}>{checking ? "Checking…" : `${out ? "Move" : "Pay"}${units ? ` ${dollars(units)}` : ""}`}</button>}
        {refused?.fix === "add_usdc" && <button type="button" className="btn btn-outline btn-lg wide-ph" onClick={onAddMoney}>Add money</button>}
      </div>
      {out
        ? <p className="hint">No BitCorn fee. It goes as USDC on {BASE}. To get it to your bank, cash out at Coinbase once it's there: BitCorn can't send to a bank.</p>
        : <p className="hint">Your wallet opens next, and you approve it there.</p>}
    </form>
  );
}

function Row({ label, small, children }: { label: string; small?: boolean; children: React.ReactNode }) {
  return <div className="r"><span>{label}</span><strong className={small ? "small" : undefined}>{children}</strong></div>;
}
function Problem({ children }: { children: React.ReactNode }) {
  return <div className="mark warn" role="alert"><i aria-hidden><Icon name="warn" /></i><span>{children}</span></div>;
}
