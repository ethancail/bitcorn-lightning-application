// Your dollars, Auto-Buy and Grain today: what a member uses beside their
// bitcoin. Each reads for itself, and shows only what is true for this member.

import { Link } from "react-router-dom";
import { api, type SubscriptionStatus } from "../../api/client";
import { stablecoinApi, type BalanceResponse, type WalletStatusResponse } from "../../stablecoin/client";
import { groupThousands } from "../../stablecoin/contract";
import { isRailGated, railGateNoticeFor } from "../../stablecoin/railAccess";
import { hasRegisteredWallet, isAwaitingFirstSync } from "../../stablecoin/walletStatusView";
import { LAST_BUY_PATH } from "../../autoBuy/lastBuy";
import { ageLabel } from "../freshness";
import { autoBuyView } from "./autoBuyView";
import { Box, Reading, Row, State, type Price } from "./parts";
import { usePolled, type Polled } from "./usePolled";

type Dollars = { wallet: WalletStatusResponse; balance: BalanceResponse | null };

/** The linked wallet and what is in it, as the node has them. A wallet the node hasn't looked into yet (404) has no balance, not a zero. */
export function useDollars(): Polled<Dollars> {
  return usePolled(async () => {
    const wallet = await stablecoinApi.getWalletStatus();
    const balance = hasRegisteredWallet(wallet) ? await stablecoinApi.getBalance().catch(noneYet) : null;
    return { wallet, balance };
  }, 60_000);
}

const noneYet = (e: { status?: number }): null => {
  if (e?.status === 404) return null;
  throw e;
};

export function YourDollars({ dollars, status }: { dollars: Polled<Dollars>; status: SubscriptionStatus | null }) {
  const title = "Your dollars";
  if (!dollars.data) return <Unread title={title} what="your wallet" state={dollars.state} />;
  const { wallet, balance } = dollars.data;
  /** The node offered the BitCorn wallet once and doesn't any more: nothing here may lead money into it. */
  const turnedOff = wallet.wallet_kind === "bitcorn" && wallet.bitcorn_wallet_url === undefined;

  if (!hasRegisteredWallet(wallet)) {
    const create = wallet.bitcorn_wallet_url !== undefined;
    return (
      <Box title={title}>
        <p>To pay and get paid in digital dollars.</p>
        <div className="home-foot">
          <Link className="btn btn-outline btn-block" to="/stablecoin">{create ? "Create your BitCorn wallet" : "Link your Base wallet"}</Link>
        </div>
      </Box>
    );
  }

  const gated = isRailGated(status);
  const old = balance !== null && (balance.staleness_label === "stale" || balance.staleness_label === "very_stale" || dollars.state === "old");
  const age = old ? `Last read ${ageLabel((dollars.freshness.lastSuccessAt ?? Date.now()) - balance.staleness_seconds * 1000, Date.now())}` : null;
  return (
    <Box title={title}>
      {balance ? (
        <p className="home-figure" data-testid="dollars">{groupThousands(balance.balance_human)} <span className="home-unit">USDC</span></p>
      ) : (
        <p>{isAwaitingFirstSync(wallet) ? "Checking your balance…" : "We can't read your balance right now"}</p>
      )}
      <p className="home-small">
        In your {wallet.wallet_kind === "bitcorn" ? "BitCorn wallet" : "MetaMask"}
        {age && <><br />{age}</>}
      </p>
      <div className="home-foot">
        {gated || turnedOff ? (
          <>
            {gated && <p className="home-small">{railGateNoticeFor(status, wallet.wallet_kind === "bitcorn" ? "linked" : null).headline}.</p>}
            <Link className="btn btn-outline btn-block" to="/stablecoin">See your payments</Link>
          </>
        ) : (
          <div className="home-two">
            <Link className="btn btn-outline" to="/stablecoin?open=send">Send</Link>
            <Link className="btn btn-outline" to="/stablecoin?open=getpaid">Get paid</Link>
          </div>
        )}
      </div>
    </Box>
  );
}

const STATE_WORD = { on: "On", waiting: "Waiting", paused: "Paused", off: "Off" } as const;

export function AutoBuyBox() {
  const status = usePolled(() => api.getAutoBuyStatus(), 60_000);
  // How much the next buy is depends on the price. Without this answer the box says nothing of it.
  const model = usePolled(() => api.getAutoBuyModel(), 300_000);
  const title = "Auto-Buy";
  if (!status.data) return <Unread title={title} what="Auto-Buy" state={status.state} />;
  const view = autoBuyView(status.data, model.data ?? null, Date.now());
  if (view.kind === "none") {
    return (
      <Box title={title}>
        <p>To buy bitcoin a little at a time.</p>
        <div className="home-foot"><Link className="btn btn-outline btn-block" to="/auto-buy">Set it up</Link></div>
      </Box>
    );
  }
  const old = status.state === "old" && status.freshness.lastSuccessAt !== null;
  return (
    <Box
      title={title}
      state={<State good={view.good && !old}>{old ? `Last read ${ageLabel(status.freshness.lastSuccessAt!, Date.now())}` : STATE_WORD[view.kind]}</State>}
    >
      <p className="home-figure">
        {view.plan}
        {view.moreWhenCheap && <span className="home-small">, <span className="home-whole">more when bitcoin is cheap</span></span>}
      </p>
      {view.last && <p className="home-small">{view.last}</p>}
      {view.line && <p className="home-small">{view.line}</p>}
      <div className="home-foot">
        <Link className="btn btn-outline btn-block" to={view.why === "lastBuy" ? LAST_BUY_PATH : "/auto-buy"}>{view.why ? "See why" : "Change it"}</Link>
      </div>
    </Box>
  );
}

const DAY_MS = 86_400_000;
const perBushel = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** No box without a price: a farmer has their own places to look, and a dash says nothing. */
export function GrainToday({ price }: { price: Price }) {
  // As often as the prices themselves are fetched.
  const grain = usePolled(() => api.getCommodityPrices(), 600_000);
  if (!grain.data) return <Unread title="Grain today" what="the grain prices" state={grain.state} />;
  const { corn, soybeans } = grain.data;
  if (!corn && !soybeans) return null;
  const readAt = Date.parse((corn ?? soybeans)!.updated_at);
  const old = Number.isFinite(readAt) && Date.now() - readAt > DAY_MS;
  return (
    <Box title={old ? `Grain on ${new Date(readAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : "Grain today"}>
      <div className="home-rows">
        {corn && <Row label="Corn"><strong>{perBushel(corn.price)}</strong></Row>}
        {soybeans && <Row label="Soybeans"><strong>{perBushel(soybeans.price)}</strong></Row>}
        {corn && price !== null && (
          <Row label="1 bitcoin buys">
            <div className="home-amount">
              <strong>{Math.floor(price / corn.price).toLocaleString("en-US")} bushels</strong>
              <span className="home-small">of corn</span>
            </div>
          </Row>
        )}
      </div>
    </Box>
  );
}

/** A box before its first answer: still reading, or couldn't. */
function Unread({ title, what, state }: { title: string; what: string; state: Polled<unknown>["state"] }) {
  return (
    <Box title={title}>
      {state === "failed" ? <p>Couldn't read {what}. It tries again by itself.</p> : <><Reading figure /><Reading width="60%" /></>}
    </Box>
  );
}
