// What the BitCorn wallet was last asked, and what became of it. The page's side
// of "Approve in your wallet": for a payment it takes ApproveInWallet.tsx's place.
//
// The rules for what may be said are walletTrips.ts's. In one tab the page is
// loaded again when the member comes back, so this shows by itself and not
// inside the form that asked.
//
// "Nothing was sent" is said of this one request. It is never "your money is still
// in your wallet": one before it may have gone. When one before it is in doubt,
// that is said here too, with the way to settle it first.

import type { ReactNode } from "react";
import { getAddress } from "viem";
import { basescanTxUrl, dollars } from "../contract";
import { anew, type BitcornWallet } from "../useBitcornWallet";
import type { Names } from "../useNames";
import { sameBill, type Elsewhere } from "../twoWallets";
import { isLive, type Ask, type Trip } from "../walletTrips";
import { DEFAULT_CHAIN } from "../wagmi";
import AddressInFours from "./AddressInFours";
import { PaidBefore } from "./EarlierTry";
import NameIt from "./NameIt";
import { RemoveIt, YourWalletOnScan } from "./TakeOff";
import { Icon, Tick } from "../../components/icons";

type MoneyAsk = Extract<Ask, { type: "pay" | "send" }>;
const isMoney = (ask: Ask): ask is MoneyAsk => ask.type === "pay" || ask.type === "send";

/** Money that went or didn't: nobody has said. */
export interface Doubt {
  key: string;
  /** "$5.00 to My Coinbase account" */
  what: string;
  /** Small letters; null for money that was to come in. */
  address: string | null;
  units: string | null;
  /** Ask the wallet about this very one. Absent when it can't be asked from here. */
  check?: () => void;
  /** MetaMask was asked for it: this wallet can't tell, and the amount can differ for the same bill (twoWallets.ts). */
  metaMask?: true;
}

export default function WalletTripPanel({ wallet, trip, linkedAddress, names, doubts = [], paidByAnother, paidAlready = [] }: {
  wallet: BitcornWallet;
  trip: Trip;
  linkedAddress: string | null;
  names: Names;
  /** All of them but the one this is about, the newest first. */
  doubts?: Doubt[];
  /** Another wallet has paid this very bill, or has sent it. */
  paidByAnother?: Elsewhere;
  /** This very wallet has, lately. */
  paidAlready?: Elsewhere[];
}) {
  const { ask, state } = trip;
  // The name the wallet was given. One given since, on this very panel, only counts once the money has gone.
  const name = isMoney(ask) ? ask.name ?? (state === "sent" ? names.of(ask.recipient) : null) : null;
  const said = words(trip, name, doubts.length + paidAlready.length > 0);
  const over = state === "cancelled" || state === "closed" || state === "failed";
  const to = isMoney(ask) ? ask.recipient.toLowerCase() : null;
  const alike = doubts.find((d) => isMoney(ask)
    ? d.address === to && (d.units === ask.amount || (d.metaMask && ask.type === "pay" && sameBill({ recipient: d.address!, units: BigInt(d.units!) }, { recipient: ask.recipient, units: BigInt(ask.amount) })))
    : ask.type === "collect" && d.address === null);
  const doubt = over && (isMoney(ask) || ask.type === "collect") ? alike ?? doubts.find((d) => d.address === to) ?? doubts[0] : undefined;
  return (
    <section className="panel ops">
      <div className="panel-body" role="status" data-trip={state}>
        <div className={said.good ? "mark big" : "mark warn big"}>
          {!said.plain && <i aria-hidden>{said.good ? <Tick /> : <Icon name={isLive(trip) ? "clock" : "warn"} />}</i>}
          <span>{said.title}</span>
        </div>
        {said.text && <p>{said.text}</p>}
        {over && paidByAnother && (
          <div className="alert-in amber" data-paid-by-another>
            <i aria-hidden><Icon name="warn" /></i>
            <div>
              <strong>{paidByAnother.told ? "Your node was told that you" : "You"} {paidByAnother.state === "went" ? "paid" : "sent"} {dollars(paidByAnother.units)} to the same address with {paidByAnother.by === "bitcorn" ? "the BitCorn wallet you had linked before" : "MetaMask"}{paidByAnother.state === "went" ? ", and it went." : ". It isn't confirmed yet."}</strong>{" "}
              With BitCorn's fee, that can be this same bill. If it is, don't pay it again{paidByAnother.state === "went" ? "" : " unless you know that it failed or was cancelled"}.
            </div>
          </div>
        )}
        {over && isMoney(ask) && paidAlready.length > 0 && <PaidBefore payments={paidAlready} />}
        {doubt && (
          <div className="alert-in amber" data-doubt>
            <i aria-hidden><Icon name="warn" /></i>
            <div>
              <strong>We still can't tell if {doubt.address === null ? "the money you brought over before arrived" : `your earlier ${doubt.what} went`}.</strong>
              {doubt.address === null ? "It may be there already, so check before you start again." : `It may have gone, so don't send it again yet.${doubt.metaMask ? " Look in MetaMask." : ""}`}
              {doubt.check && <div className="acts"><button type="button" className="btn btn-primary btn-lg" onClick={doubt.check}>Check in my wallet</button></div>}
            </div>
          </div>
        )}
        {isMoney(ask) && state !== "sent" && (
          <div className="f">
            <div className="lab">To</div>
            {/* In the same capitals as the wallet shows it: the member is asked to compare the two. */}
            <div className="addrbox">
              {name && <div className="who-name">{name}</div>}
              <AddressInFours address={getAddress(ask.recipient)} label="Paying" />
            </div>
          </div>
        )}
        {isMoney(ask) && state === "sent" && names.of(ask.recipient) === null && (
          <div><NameIt address={ask.recipient} names={names} place={ask.type === "send"} label="Save a name for next time" /></div>
        )}
        {trip.forgotten && state === "unknown" && (isMoney(ask) || ask.type === "collect") && <YourWalletOnScan wallet={ask.address} />}
        {trip.txHash && (
          <a className="txt" href={basescanTxUrl(DEFAULT_CHAIN.id, trip.txHash)} target="_blank" rel="noopener noreferrer">
            See it on BaseScan&nbsp;↗
          </a>
        )}
        {!isLive(trip) && (
          <div className="acts">
            {/* The very same request again: a payment by its reference, a move by its id. So the wallet can say what became of it, and never sends it twice. */}
            {state === "unknown" && !trip.forgotten && (isMoney(ask) || ask.type === "collect") && (
              <button type="button" className="btn btn-primary btn-lg" onClick={() => wallet.start(ask)}>Check in my wallet</button>
            )}
            {over && trip.code !== "not_linked_now" && !(doubt && doubt === alike) && !paidByAnother && (ask.type !== "pay" || wallet.others.read) && (
              <button type="button" className={doubt || paidAlready.length > 0 ? "btn btn-outline btn-lg" : "btn btn-primary btn-lg"} onClick={() => wallet.start(ask.type === "link" ? { type: "open" } : anew(ask))}>Try again</button>
            )}
            <button type="button" className="btn btn-outline btn-lg" onClick={wallet.clearTrip}>{said.good ? "Done" : "Close"}</button>
          </div>
        )}
        {trip.forgotten && state === "unknown" && (isMoney(ask) || ask.type === "collect") && (
          <RemoveIt onRemove={() => { if (ask.type === "pay") wallet.dismiss(ask.tradeRef); else wallet.dismissMove(ask.id!); wallet.clearTrip(); }} />
        )}
      </div>
    </section>
  );
}

/** What the wallet's own window has already explained is only named here. */
const REASONS: Record<string, string> = {
  members_only: "BitCorn pays the network fee for active members, and your node couldn't show that your membership is active.",
  membership_unchecked: "BitCorn couldn't check your membership just now. That isn't about your membership or your money. Try again in a few minutes.",
  not_linked_now: "It was asked of a wallet that isn't linked to your node any more. If you still want to pay, start a new payment.",
  ticket_ended: "It was open for too long.",
  withdrawn: "It was already cancelled or stopped, here or in another window of your wallet.",
  too_little_usdc: "Your wallet doesn't hold that much money.",
  recipient_listed: "That address is on a sanctions list.",
  reverted: "The network turned it down.",
  never_ran: "The network never took it.",
};

interface Said { title: string; text?: ReactNode; good?: boolean; /** Neither good nor bad: no sign beside it. */ plain?: boolean }

function words({ ask, state, code, message, unheard, forgotten }: Trip, name: string | null, others: boolean): Said {
  const amount = isMoney(ask) ? dollars(BigInt(ask.amount)) : "";
  const whom = name ? ` to ${name}` : "";
  const why = message ?? (code && REASONS[code]);
  // Of this request alone, and never of the member's money.
  const nothing = ask.type === "collect" ? ` ${others ? "Nothing was brought over this time." : "Nothing was brought over."}` : isMoney(ask) ? ` ${others ? "Nothing was sent this time." : "Nothing was sent."}` : "";
  const offline = code === "offline" ? "No internet connection, so your wallet couldn't open." : null;
  if (offline && state === "closed") return { title: `${offline}${nothing}`, text: "Try again when you're back online." };
  if (ask.type === "collect") {
    switch (state) {
      case "waiting": return { title: "Go on in your wallet", text: "It asks MetaMask for one signature, and then for your approval. Nothing has moved yet." };
      case "asking": return { title: "Asking your wallet if your money came over", text: "It may be there already. See what your wallet says." };
      case "sending": return { title: "Waiting for your money to come over", text: "It takes a few seconds." };
      case "sent": return { good: true, title: "Your money is in your wallet.", text: "The network has confirmed it." };
      case "closed": return { title: `Your wallet was closed before it finished.${nothing}` };
      case "failed": return { title: `It didn't come over.${nothing}`, text: why };
      case "unknown": return forgotten
        ? { title: "We can't tell if your money came over.", text: "Your wallet doesn't remember it, so it can't tell you. Look at what is left in MetaMask before you start again." }
        : unheard
        ? { title: "Did you approve bringing your money over?", text: "If you did, it may be in your wallet already. Check there before you start again." }
        : { title: "We can't tell yet if your money came over.", text: offline ? `${offline} Check there once you're back online, before you start again.` : "Check in your wallet before you start again." };
    }
  }
  // Stopped at the last step of getting a wallet. The wallet is there: it was made, or opened, before the link was asked for.
  const unlinked: Said | null = ask.type === "link" && !ask.linked
    ? { plain: true, title: "Your wallet isn't linked to this page yet.", text: "The wallet itself is fine. Keep your 12 words or your second device: they open it. Try again to link it." } : null;
  switch (state) {
    case "waiting":
      return isMoney(ask)
        ? { title: `Approve ${amount}${whom} in your wallet`, text: "Check the amount and the address there. Nothing of it has left your wallet yet." }
        : { title: "Go on in your wallet", text: "It's open in its own window. If you don't see it, look behind this one." };
    case "asking":
      return { title: `Asking your wallet what became of ${amount}`, text: `It may already have been sent, so don't ${ask.type === "send" ? "move" : "pay"} it again. See what your wallet says.` };
    case "sending":
      return { title: "Waiting for it to go through", text: `You approved ${amount}${whom}. It takes a few seconds.` };
    case "linking":
      return { title: "Linking your wallet…" };
    case "sent": {
      if (ask.type !== "pay") return { good: true, title: `You moved ${amount}${whom}.`, text: "The network has confirmed it." };
      // What they got isn't said here: the fee can have changed since this page read it. The list has it from the network's record.
      return { good: true, title: `You paid ${name ? `${name} ` : ""}${amount}, BitCorn's fee included.`, text: "The network has confirmed it." };
    }
    case "linked":
      return { good: true, title: "Your wallet is ready and linked." };
    case "opened":
      return { good: true, title: "Your wallet opens on this device." };
    case "cancelled":
      return unlinked ?? { plain: true, title: `Cancelled.${nothing}` };
    case "closed":
      if (unlinked) return unlinked;
      // The page may have been loaded again with the wallet still open: then it isn't closed, and its answer still counts.
      return isMoney(ask)
        ? { title: `Your wallet was closed before it finished.${nothing}` }
        : { title: "Your wallet hasn't finished.", text: "If its window is still open, go on there. If not, try again." };
    case "failed":
      return { title: `${isMoney(ask) ? "It didn't go through." : "That didn't work."}${nothing}`, text: why };
    case "unknown": {
      const yet = ask.type === "send" ? "move it again yet" : "pay again yet";
      // It was asked, and doesn't know. Asking it once more gives no other answer.
      if (forgotten) return { title: `We can't tell if your ${amount} went.`, text: `Your wallet doesn't remember it, so it can't tell you. ${ask.type === "send" ? "Look in the account it was for before you move it again." : "Ask them if it came before you pay again."}` };
      return unheard
        // Whoever went back before approving and whoever's answer was lost look the same from here. So there is a sentence for each, and the member knows which one is theirs.
        // "This time": one asked for before may have gone.
        ? { title: `Did you approve the ${amount}${whom}?`, text: `Don't ${yet}: if you approved it in your wallet, it may have gone. If you went back before you approved it, nothing was sent this time. Not sure? Check in your wallet.` }
        : { title: `We can't tell yet if your ${amount} went.`, text: offline ? `${offline} It may have gone, so don't ${yet}. Check in your wallet once you're back online. It stays in your list.` : `It may have gone, so don't ${yet}. Check in your wallet first. It stays in your list.` };
    }
  }
}
