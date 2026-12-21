// LinkWalletCard — the member dashboard's "Link your Base wallet" card.
//
// Shown while GET /api/stablecoin/wallet reports no linked wallet, to every
// member who sees the Stablecoin nav entry: that includes a `prepay` member,
// who can link while the membership payment confirms, so the up-to-an-hour
// confirmation wait no longer sits in front of the wallet link. Linking moves
// no money; sending stays gated on the Stablecoin page (railAccess.ts).
//
// It links to /stablecoin rather than rendering the registration panel inline:
// the panel's wallet states (Reconnect, Replace, Disconnect, wrong network)
// live on that page, and one place for them is easier to keep right.
//
// A failed or pending wallet read shows nothing: a card that might be wrong is
// worse than none on a dashboard.

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { SubscriptionStatus } from "../../api/client";
import { ALERT_VARIANT_CLASS, SEVERITY_ICON } from "../../components/subscriptionBanner";
import { stablecoinApi } from "../client";
import { isStablecoinEntryHidden, railAccessFor } from "../railAccess";
import { hasRegisteredWallet } from "../walletStatusView";

export default function LinkWalletCard({ subStatus }: { subStatus: SubscriptionStatus | null }) {
  const [noWallet, setNoWallet] = useState(false);

  useEffect(() => {
    let cancelled = false;
    stablecoinApi
      .getWalletStatus()
      .then((s) => {
        if (!cancelled) setNoWallet(!hasRegisteredWallet(s));
      })
      .catch(() => {
        // Leave the card hidden.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!noWallet || isStablecoinEntryHidden(subStatus)) return null;
  const access = railAccessFor(subStatus);
  const prepay = access.kind === "gated" && access.tier === "prepay";

  return (
    <div className={`alert ${ALERT_VARIANT_CLASS.info} member-sub-banner`} data-link-wallet>
      <span className="alert-icon" aria-hidden>{SEVERITY_ICON.info}</span>
      <div className="member-sub-banner-body">
        <div className="member-sub-banner-headline">Link your Base wallet</div>
        <div>
          Send and receive USDC with other Bitcorn members. Linking asks your wallet for one
          signature and costs nothing.
          {prepay && " You can do it now, while your membership payment confirms."}
        </div>
        <Link className="member-sub-banner-link" to="/stablecoin">
          Link your Base wallet →
        </Link>
      </div>
    </div>
  );
}
