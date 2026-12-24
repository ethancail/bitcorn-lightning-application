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

import { useEffect, useRef, useState } from "react";
import { getAddress } from "viem";
import { usePublicClient } from "wagmi";
import type { SubscriptionStatus } from "../../api/client";
import { cleanName, nameKey } from "../../bitcorn-wallet/src/names.ts";
import { hasTypo, shortAddress, TYPO } from "../address";
import type { ContractStateResponse, SyncCursorResponse } from "../client";
import { dollars, ERC20_ABI, formatFeeRatePct, formatUsdcExact, parseUsdcAmount, USDC_ADDRESS_BY_CHAIN, withoutThousandsCommas } from "../contract";
import { feePreviewSplit } from "../feePreview";
import { timesPaid, whoToOffer, type PaidPerson } from "../payments";
import type { PendingEntry } from "../pendingStore";
import { isAddressLike } from "../submitGuard";
import { newTradeRef } from "../tradeRef";
import { useBitcornSettle } from "../useBitcornSettle";
import type { BitcornWallet } from "../useBitcornWallet";
import type { Names } from "../useNames";
import { DEFAULT_CHAIN } from "../wagmi";
import AddressInFours from "./AddressInFours";
import SupportText from "./SupportText";

/** The checks wait until the member has stopped typing. */
const TYPING_MS = 400;
/** Where USDC has to be sent on. */
export const BASE = DEFAULT_CHAIN.id === 8453 ? "the Base network" : "the Base Sepolia test network";
const BUSY = "Your wallet is still open on something else. Finish that or close it first. Nothing was sent.";

interface Props {
  /** Money out to the member's own place: no fee, and not a payment through BitCorn. */
  out: boolean;
  contractState: ContractStateResponse | null;
  cursor: SyncCursorResponse | null;
  memberPubkey: string;
  walletAddress: string;
  subscriptionStatus: SubscriptionStatus | null;
  /** As the node last saw it, or null. */
  balanceUnits: bigint | null;
  people: PaidPerson[];
  pending: PendingEntry[];
  names: Names;
  /** Whom to pay, when a payment's "Pay again" was tapped. */
  to: string | null;
  disabled: boolean;
  bitcorn: BitcornWallet;
  onClose: () => void;
  onAddMoney: () => void;
}

export default function MoneyForm(props: Props) {
  const { out, names, people, bitcorn, onClose } = props;
  const [to, setTo] = useState(props.to);
  const [typed, setTyped] = useState("");
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Each screen replaces the control just used: focus goes to its title.
  const rootRef = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else rootRef.current?.querySelector<HTMLElement>("[data-task-title]")?.focus();
  }, [to]);

  if (to !== null) return <div ref={rootRef}><HowMuch {...props} to={to} bitcorn={bitcorn} onBack={() => setTo(null)} /></div>;

  const pasted = typed.replace(/\s+/g, "");
  const isAddress = isAddressLike(pasted);
  const looksLikeOne = /^0x/i.test(pasted);
  const known = isAddress ? names.of(pasted) : null;
  const choices = whoToOffer(out, names.list, people).filter((c) => looksLikeOne || typed.trim() === "" || (c.name !== null && nameKey(c.name).includes(nameKey(typed))));

  async function next(e: React.FormEvent) {
    e.preventDefault();
    if (!isAddress) {
      if (!looksLikeOne && choices.length === 1) return setTo(choices[0].address);
      return setProblem(looksLikeOne ? "That isn't a full address. It starts with 0x and has 42 characters." : out ? "Paste the address of the place. It starts with 0x." : "Nobody has that name here yet. Paste their address: it starts with 0x.");
    }
    if (hasTypo(pasted)) return setProblem(TYPO);
    if (name.trim() !== "" && cleanName(name) !== known) {
      setSaving(true);
      const wrong = await names.save(pasted, name, out);
      setSaving(false);
      if (wrong) return setProblem(wrong);
    }
    setTo(pasted);
  }

  return (
    <div ref={rootRef}>
      <form className="stablecoin-form sc-task" onSubmit={(e) => void next(e)}>
        <div className="task-h">
          <h2 tabIndex={-1} data-task-title>{out ? "Where to?" : "Who are you paying?"}</h2>
          <button type="button" className="txt" onClick={onClose}>Close</button>
        </div>
        {choices.length > 0 && (
          <ul className="who">
            {choices.map((c) => (
              <li key={c.address}>
                <button type="button" onClick={() => setTo(c.address)}>
                  <span className={c.name ? "t" : "t ident"}>{c.name ?? shortAddress(c.address)}</span>
                  <span className="s">{c.name && <span className="ident">{shortAddress(c.address)}</span>}{c.paid && <span>Paid {timesPaid(c.paid.times)}, last {dollars(c.paid.lastUnits)}</span>}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="f">
          <label htmlFor="sc-who">{choices.length > 0 ? (out ? "Or somewhere new" : "Or someone new") : out ? "The address to move it to" : "Their address"}</label>
          <input
            id="sc-who" className="in-box" spellCheck={false} autoComplete="off" autoCapitalize="off" value={typed}
            placeholder={!out && names.list.length > 0 ? "Type a name, or paste an address" : "Paste it here. It starts with 0x"}
            onChange={(e) => { setTyped(e.target.value); setProblem(null); }}
          />
          {!isAddress && (out ? (
            <div className="hint">For Coinbase: open your Coinbase account, choose to receive USDC on {BASE}, and copy the address it shows.</div>
          ) : (
            choices.length === 0 && typed === "" && <div className="hint">They find it in BitCorn under “Get paid”, and can send it to you.</div>
          ))}
        </div>
        {isAddress && (known !== null ? (
          <div className="mark"><i aria-hidden>✓</i><span>That's {known}.</span></div>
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
      </form>
    </div>
  );
}

function HowMuch({ out, to, contractState, cursor, memberPubkey, walletAddress, subscriptionStatus, balanceUnits, pending, names, disabled, bitcorn, onClose, onAddMoney, onBack }: Props & { to: string; onBack: () => void }) {
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const name = names.of(to);
  const plain = withoutThousandsCommas(amount.replace(/^\s*\$/, ""));
  const units = parseUsdcAmount(plain);
  const split = feePreviewSplit(contractState, plain);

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
    // The fee state too: the node reads it again every minute, and may only just have it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [out, to, plain, disabled, contractState?.settlement_router_address, contractState?.is_paused]);

  // All of it, to the last digit: as the network says now, and only when it can't be asked as the node last saw it.
  const client = usePublicClient({ chainId: DEFAULT_CHAIN.id });
  const [holds, setHolds] = useState(balanceUnits);
  const [asLastSeen, setAsLastSeen] = useState(false);
  async function allOfIt() {
    setProblem(null);
    const now = await client
      ?.readContract({ address: USDC_ADDRESS_BY_CHAIN[DEFAULT_CHAIN.id], abi: ERC20_ABI, functionName: "balanceOf", args: [walletAddress as `0x${string}`] })
      .catch(() => null);
    const all = now ?? balanceUnits ?? 0n;
    setHolds(all);
    setAsLastSeen(now == null);
    setAmount(formatUsdcExact(all));
  }

  // One payment, one reference: the same for as long as it is the same payment.
  const refFor = useRef<{ payment: string; tradeRef: `0x${string}` } | null>(null);
  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (disabled) return;
    if (units === null || units === 0n) return setProblem("That isn't an amount. Use numbers, like 1850 or 1850.50.");
    if (out) {
      if (holds !== null && units > holds) return setProblem(`You have ${dollars(holds)}. Nothing was sent.`);
      const asked = bitcorn.start({ type: "send", address: walletAddress as `0x${string}`, recipient: to.trim() as `0x${string}`, amount: units.toString(), ...(name ? { name } : {}) });
      return asked ? onClose() : setProblem(BUSY);
    }
    if (!settle.ready) return;
    const payment = `${to.toLowerCase()} ${units}`;
    if (refFor.current?.payment !== payment) refFor.current = { payment, tradeRef: newTradeRef() };
    void settle.submit({ recipient: to, amount: plain, reference: note ?? "", walletFeeShown: false, tradeRef: refFor.current.tradeRef });
  }

  const refused = settle.step.kind === "error" ? settle.step : null;
  const same = (address: string) => address.toLowerCase() === to.trim().toLowerCase();
  const maybeSent = bitcorn.inDoubt.find((p) => same(p.recipient_address));
  const onItsWay = pending.find((p) => p.status === "submitted" && same(p.recipient_address));
  // Why paying is off, in the order that matters to the member.
  const off = disabled
    ? "This page can't reach your node, so sending is off. What you typed is kept."
    : out ? null
    : contractState?.is_paused
    ? "Payments are paused for everyone right now. Try again later."
    : !contractState
    ? "We can't read BitCorn's fee right now. Try again in a minute."
    : null;
  const ready = off === null && units !== null && units > 0n && (out || (settle.ready && split !== null));
  const checking = !out && off === null && units !== null && units > 0n && !settle.ready && !refused;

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
      {maybeSent && <Problem>A payment of {dollars(BigInt(maybeSent.amount_units_raw))} to this address may already have been sent. Look for it in your payments before you pay again.</Problem>}
      {onItsWay && <Problem>A payment of {dollars(BigInt(onItsWay.amount_units_raw))} to this address is still on its way.</Problem>}
      <div className="f">
        <label htmlFor="sc-amount">
          <span>How much?</span>
          {balanceUnits !== null && (out
            ? <button type="button" className="txt" onClick={() => void allOfIt()}>All of it</button>
            : <span className="quiet">You have {dollars(balanceUnits)}</span>)}
        </label>
        <div className="amt-in">
          <span aria-hidden className="cur">$</span>
          <input id="sc-amount" className="in-box" inputMode="decimal" autoComplete="off" placeholder="0.00" value={amount} onChange={(e) => { setAmount(e.target.value); setProblem(null); setAsLastSeen(false); }} />
        </div>
        {asLastSeen && <div className="hint">We can't reach the network, so this is what your node last saw. Anything that came in since stays in your wallet.</div>}
      </div>
      {!out && split && contractState && split.senderPays > 0n && (
        <div className="two">
          <Row label="You pay">{dollars(split.senderPays)}</Row>
          <Row label={`BitCorn's fee (${formatFeeRatePct(contractState.current_fee_bps)}%)`} small>{dollars(split.fee)}</Row>
          <Row label="They get">{dollars(split.recipientGets)}</Row>
        </div>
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
      {off && <Problem>{off}</Problem>}
      {problem && <Problem>{problem}</Problem>}
      {refused && (
        <div className="alert-in red" role="alert">
          <i aria-hidden>✕</i>
          <div><SupportText message={refused.fix === "add_usdc" ? "You don't have that much. Nothing was sent. Pay less, or add money first." : refused.message} /></div>
        </div>
      )}
      <div className="acts">
        {refused?.fix === "change_address"
          ? <button type="button" className="btn btn-primary btn-lg wide-ph" onClick={onBack}>Change the address</button>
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
  return <div className="mark warn" role="alert"><i aria-hidden>⚠</i><span>{children}</span></div>;
}
