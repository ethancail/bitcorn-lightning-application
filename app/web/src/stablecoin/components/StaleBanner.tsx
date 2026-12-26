// StaleBanner: how far behind the node's view of Base is (spec amendment §7).
// Nothing under 3 minutes, a mild line to 15 minutes, a plainer one after that.
//
// The threshold logic mirrors app/api/src/stablecoin/staleness.ts —
// the API surfaces `staleness_label: "fresh" | "stale" | "very_stale"`
// already classified. This component renders against that label rather
// than re-classifying client-side, so any future threshold tuning
// happens in a single place.

import type { SyncCursorResponse } from "../client";

export default function StaleBanner({
  cursor,
}: {
  cursor: SyncCursorResponse | null;
}) {
  if (!cursor) return null;
  if (cursor.staleness_label === "fresh") return null;

  // A block and no success yet: only a part of the past is read (docs/API.md). The
  // sentence has to be true whether the node is reading now or the Worker has stopped
  // answering, the first time ever or anew for another router or network. Without a
  // linked wallet the node reads nothing, so then the page gives this no cursor.
  // `stablecoin-unread` keeps the list from calling itself empty (styles.css).
  if (cursor.staleness_label === "never_synced" && cursor.last_synced_block_number > 0) {
    return (
      <div className="sub-alert sub-alert-dashed stablecoin-banner stablecoin-unread" role="status">
        <span className="sub-alert-icon" aria-hidden>◌</span>
        <div className="sub-alert-body">
          Your node hasn't read all past settlements yet. Some may be missing here.
        </div>
      </div>
    );
  }

  // Without a block:
  // never_synced renders NOTHING, and that is the accurate answer.
  //
  // The cursor sits at its seeded 0 whenever the sync loop has never recorded a
  // success — overwhelmingly because no BASE wallet is registered yet, in which
  // case sync.ts returns `no_wallets` before it ever contacts the Worker.
  // Nothing is broken and nothing is late. This state used to fall through to
  // the very_stale branch below and render "Settlement data is significantly out
  // of date (cursor age: 29,758,925 min)" in prominent red — a false alarm shown
  // to every subscriber who opened this page before connecting a wallet.
  //
  // The page's first step already explains the pre-registration state, so a
  // second banner here would be noise on the common path. Absence is the honest
  // signal, the same convention as subscriptionBanner.ts.
  //
  // The genuinely degraded never-synced case (wallet registered, Worker
  // unconfigured or refusing) is deliberately quiet here too: the member cannot
  // act on it. It belongs in operator logs, not a member banner.
  if (cursor.staleness_label === "never_synced") return <span className="stablecoin-unread" hidden />;

  return (
    <div className="mark warn" role="status">
      <i aria-hidden>⚠</i>
      <span>
        {cursor.staleness_label === "stale"
          ? "What you see may be a few minutes old. BitCorn is reconnecting."
          : "This page is running behind. You can still send, but a new payment may take longer to show."}
      </span>
    </div>
  );
}
