// What the BitCorn wallet was last asked, and what became of it. The page's side
// of "Approve in your wallet": for a payment it takes ApproveInWallet.tsx's place.
//
// The rules for what may be said are walletTrips.ts's. In one tab the page is
// loaded again when the member comes back, so this shows by itself and not
// inside the form that asked.

import type { ReactNode } from "react";
import { getAddress } from "viem";
import type { ContractStateResponse } from "../client";
import { basescanTxUrl, formatUsdcGrouped } from "../contract";
import type { BitcornWallet } from "../useBitcornWallet";
import { isLive, type Ask, type Trip } from "../walletTrips";
import { DEFAULT_CHAIN } from "../wagmi";
import AddressInFours from "./AddressInFours";

type MoneyAsk = Extract<Ask, { type: "pay" | "send" }>;
const isMoney = (ask: Ask): ask is MoneyAsk => ask.type === "pay" || ask.type === "send";

export default function WalletTripPanel({ wallet, trip, contractState, linkedAddress }: {
  wallet: BitcornWallet;
  trip: Trip;
  contractState: ContractStateResponse | null;
  linkedAddress: string | null;
}) {
  const { ask, state } = trip;
  const said = words(trip, contractState?.current_fee_bps ?? null);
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
            <AddressInFours address={getAddress(ask.recipient)} label="Paying" boxed />
          </div>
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
            {state === "unknown" && ask.type === "send" && openWallet && (
              <button type="button" className="btn btn-primary btn-lg" onClick={openWallet}>Open my wallet</button>
            )}
            {(state === "cancelled" || state === "closed" || state === "failed") && trip.code !== "not_linked_now" && (
              <button type="button" className="btn btn-primary btn-lg" onClick={() => wallet.start(ask.type === "link" ? { type: "open" } : ask)}>Try again</button>
            )}
            <button type="button" className="btn btn-outline btn-lg" onClick={wallet.clearTrip}>Close</button>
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
  too_little_usdc: "Your wallet doesn't hold that much USDC.",
  recipient_listed: "That address is on a sanctions list.",
  reverted: "The network turned it down.",
  never_ran: "The network never took it.",
};

function words({ ask, state, code, message }: Trip, feeBps: number | null): { title: string; text?: ReactNode; good?: boolean } {
  const amount = isMoney(ask) ? `${formatUsdcGrouped(BigInt(ask.amount))} USDC` : "";
  const nothingSent = isMoney(ask) ? ` Nothing was sent. Your ${amount} is still in your wallet.` : "";
  switch (state) {
    case "waiting":
      return isMoney(ask)
        ? { title: `Approve ${amount} in your BitCorn wallet`, text: "Check that it shows the same address and amount. Nothing has left your wallet yet." }
        : { title: "Go on in your BitCorn wallet", text: "It's open in its own window. If you don't see it, look behind this one." };
    case "asking":
      return { title: `Asking your wallet what became of ${amount}`, text: "It may already have been sent, so don't pay it again. Your wallet tells you if it went. If it didn't, you can approve it there now." };
    case "sending":
      return { title: "Waiting for it to go through", text: `You approved ${amount}. It takes a few seconds.` };
    case "linking":
      return { title: "Linking your wallet…" };
    case "looking":
      return { title: "Looking for your payment on the network…", text: `Your ${amount} may have been sent, so don't pay again yet.` };
    case "sent": {
      if (ask.type !== "pay") return { good: true, title: `You sent ${amount}.` };
      const units = BigInt(ask.amount);
      const gets = feeBps === null ? "" : ` They receive ${formatUsdcGrouped(units - (units * BigInt(feeBps)) / 10_000n)} USDC.`;
      return { good: true, title: `You paid ${amount}.${gets}`, text: "The network has confirmed it. It shows in your payments as on its way until your node has seen it, a few minutes from now." };
    }
    case "linked":
      return { good: true, title: "Your BitCorn wallet is linked." };
    case "opened":
      return { good: true, title: "Your BitCorn wallet opens on this device." };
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
