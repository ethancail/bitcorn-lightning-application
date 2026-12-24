// What the BitCorn wallet was last asked, and what became of it. The page's side
// of "Approve in your wallet": for a payment it takes ApproveInWallet.tsx's place.
//
// The rules for what may be said are walletTrips.ts's. In one tab the page is
// loaded again when the member comes back, so this shows by itself and not
// inside the form that asked.

import type { ReactNode } from "react";
import { getAddress } from "viem";
import type { ContractStateResponse } from "../client";
import { basescanTxUrl, dollars } from "../contract";
import type { BitcornWallet } from "../useBitcornWallet";
import type { Names } from "../useNames";
import { isLive, type Ask, type Trip } from "../walletTrips";
import { DEFAULT_CHAIN } from "../wagmi";
import AddressInFours from "./AddressInFours";
import NameIt from "./NameIt";

type MoneyAsk = Extract<Ask, { type: "pay" | "send" }>;
const isMoney = (ask: Ask): ask is MoneyAsk => ask.type === "pay" || ask.type === "send";

export default function WalletTripPanel({ wallet, trip, contractState, linkedAddress, names }: {
  wallet: BitcornWallet;
  trip: Trip;
  contractState: ContractStateResponse | null;
  linkedAddress: string | null;
  names: Names;
}) {
  const { ask, state } = trip;
  // The name it was asked with. One given since, on this very panel, counts too.
  const name = isMoney(ask) ? ask.name ?? names.of(ask.recipient) : null;
  const said = words(trip, contractState?.current_fee_bps ?? null, name);
  const openWallet = linkedAddress && (() => { wallet.start({ type: "open", address: linkedAddress as `0x${string}` }); });
  return (
    <section className="panel ops">
      <div className="panel-body" role="status" data-trip={state}>
        <div className={said.good ? "mark big" : "mark warn big"}>
          <i aria-hidden>{said.good ? "✓" : isLive(trip) || state === "looking" ? "…" : "⚠"}</i>
          <span>{said.title}</span>
        </div>
        {said.text && <p>{said.text}</p>}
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
        {trip.txHash && (
          <a className="txt" href={basescanTxUrl(DEFAULT_CHAIN.id, trip.txHash)} target="_blank" rel="noopener noreferrer">
            See it on BaseScan&nbsp;↗
          </a>
        )}
        {!isLive(trip) && state !== "looking" && (
          <div className="acts">
            {/* The same request again: a payment keeps its reference, so the wallet can say what became of it and never pays it twice. */}
            {state === "unknown" && ask.type === "pay" && (
              <button type="button" className="btn btn-primary btn-lg" onClick={() => wallet.start(ask)}>Ask my wallet</button>
            )}
            {state === "unknown" && (ask.type === "send" || ask.type === "collect") && openWallet && (
              <button type="button" className="btn btn-primary btn-lg" onClick={openWallet}>Open my wallet</button>
            )}
            {(state === "cancelled" || state === "closed" || state === "failed") && trip.code !== "not_linked_now" && (
              <button type="button" className="btn btn-primary btn-lg" onClick={() => wallet.start(ask.type === "link" ? { type: "open" } : ask)}>Try again</button>
            )}
            <button type="button" className="btn btn-outline btn-lg" onClick={wallet.clearTrip}>{said.good ? "Done" : "Close"}</button>
          </div>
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

/** Money brought over from MetaMask. How much is between the member and their wallet. */
const COLLECT: Partial<Record<Trip["state"], { title: string; text?: string; good?: boolean }>> = {
  waiting: { title: "Go on in your wallet", text: "It asks MetaMask for one signature, and then for your approval. Nothing has moved yet." },
  sending: { title: "Waiting for your money to come over", text: "It takes a few seconds." },
  sent: { good: true, title: "Your money is in your wallet.", text: "The network has confirmed it. Your balance here catches up in a minute or two." },
  cancelled: { title: "You cancelled. Your money is still in MetaMask." },
  closed: { title: "Your wallet was closed before it finished. Your money is still in MetaMask." },
  failed: { title: "It didn't come over. Your money is still in MetaMask." },
  unknown: { title: "We can't tell yet if your money came over.", text: "Your wallet knows: open it in this browser, and it tells you what became of it." },
};

function words({ ask, state, code, message }: Trip, feeBps: number | null, name: string | null): { title: string; text?: ReactNode; good?: boolean } {
  const amount = isMoney(ask) ? dollars(BigInt(ask.amount)) : "";
  const whom = name ? ` to ${name}` : "";
  if (ask.type === "collect" && COLLECT[state]) return { ...COLLECT[state], ...(state === "failed" ? { text: message ?? (code && REASONS[code]) } : {}) };
  const nothingSent = isMoney(ask) ? ` Nothing was sent. Your ${amount} is still in your wallet.` : "";
  switch (state) {
    case "waiting":
      return isMoney(ask)
        ? { title: `Approve ${amount}${whom} in your wallet`, text: "Check the amount and the address there. Nothing has left your wallet yet." }
        : { title: "Go on in your wallet", text: "It's open in its own window. If you don't see it, look behind this one." };
    case "asking":
      return { title: `Asking your wallet what became of ${amount}`, text: "It may already have been sent, so don't pay it again. Your wallet tells you if it went. If it didn't, you can approve it there now." };
    case "sending":
      return { title: "Waiting for it to go through", text: `You approved ${amount}${whom}. It takes a few seconds.` };
    case "linking":
      return { title: "Linking your wallet…" };
    case "looking":
      return { title: "Looking for your payment on the network…", text: `Your ${amount} may have been sent, so don't pay again yet.` };
    case "sent": {
      if (ask.type !== "pay") return { good: true, title: `You moved ${amount}${whom}.`, text: "The network has confirmed it. Your balance here catches up in a minute or two." };
      const units = BigInt(ask.amount);
      const gets = feeBps === null ? "" : `They get ${dollars(units - (units * BigInt(feeBps)) / 10_000n)}. `;
      return { good: true, title: name ? `You paid ${name} ${amount}.` : `You paid ${amount}.`, text: `${gets}The network has confirmed it. Your list says “On its way” until your node has seen it, in a few minutes.` };
    }
    case "linked":
      return { good: true, title: "Your wallet is ready and linked." };
    case "opened":
      return { good: true, title: "Your wallet opens on this device." };
    case "cancelled":
      return { title: `You cancelled.${nothingSent}` };
    case "closed":
      // The page may have been loaded again with the wallet still open: then it isn't closed, and its answer still counts.
      return isMoney(ask)
        ? { title: `Your wallet was closed before it finished.${nothingSent}` }
        : { title: "Your wallet hasn't finished.", text: "If its window is still open, go on there. If not, try again." };
    case "failed":
      return { title: `${isMoney(ask) ? "The payment didn't go through." : "That didn't work."}${nothingSent}`, text: message ?? (code && REASONS[code]) };
    case "unknown":
      return ask.type === "send"
        ? { title: `We can't tell if your ${amount} went.`, text: "It may have been sent, so don't send it again yet. Your wallet knows: open it in this browser, and it tells you what became of it." }
        : { title: `We can't tell yet if your ${amount} went.`, text: "It may have been sent, so don't pay again yet. We keep looking, and it stays in your payments until it's settled. Your wallet in this browser can tell you more." };
  }
}
