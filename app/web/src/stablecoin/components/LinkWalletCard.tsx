// LinkWalletCard — the member dashboard's "Link your Base wallet" card.
//
// Shown while GET /api/stablecoin/wallet reports no linked wallet, to every
// member who is not lapsed: that includes a `prepay` member, who can link while the membership payment confirms, so the up-to-an-hour
// confirmation wait no longer sits in front of the wallet link. Linking moves
// no money; sending stays gated on the Stablecoin page (railAccess.ts).
//
// It links to /stablecoin rather than rendering the link step inline: its wallet
// states (wrong network, another account, a signature refused) live on that page, and one place for them is easier to keep right.
//
// A failed or pending wallet read shows nothing: a card that might be wrong is
// worse than none on a dashboard.
//
// "Not now" (R-94 F3) hides it for good in this browser: linking is optional,
// and a member who said no should not be asked on every visit. The Stablecoin
// page and nav entry are unchanged, so linking later is one click away. Stored
// in localStorage (per origin, so per node), the way the theme and setup flags
// are in App.tsx; another browser shows the card once more.

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { SubscriptionStatus } from "../../api/client";
import { ALERT_VARIANT_CLASS, SEVERITY_ICON } from "../../components/subscriptionBanner";
import { stablecoinApi } from "../client";
import { isLinkWalletCardHidden, railAccessFor } from "../railAccess";
import { hasRegisteredWallet } from "../walletStatusView";
import { Icon } from "../../components/icons";

const DISMISSED_KEY = "bitcorn_link_wallet_card_dismissed";

export default function LinkWalletCard({ subStatus }: { subStatus: SubscriptionStatus | null }) {
  const [noWallet, setNoWallet] = useState(false);
  /** Whether this node offers the BitCorn wallet. */
  const [bitcorn, setBitcorn] = useState(false);
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISSED_KEY) === "1");

  useEffect(() => {
    if (dismissed) return;
    let cancelled = false;
    stablecoinApi
      .getWalletStatus()
      .then((s) => {
        if (cancelled) return;
        setNoWallet(!hasRegisteredWallet(s));
        setBitcorn(s.bitcorn_wallet_url !== undefined);
      })
      .catch(() => {
        // Leave the card hidden.
      });
    return () => {
      cancelled = true;
    };
  }, [dismissed]);

  if (dismissed || !noWallet || isLinkWalletCardHidden(subStatus)) return null;
  const access = railAccessFor(subStatus);
  const prepay = access.kind === "gated" && access.tier === "prepay";
  // BitCorn pays to set a new wallet up, so before the first payment the card is the one it was.
  const create = bitcorn && !prepay;

  return (
    <div className={`alert ${ALERT_VARIANT_CLASS.info} member-sub-banner`} data-link-wallet>
      <span className="alert-icon" aria-hidden><Icon name={SEVERITY_ICON.info} /></span>
      <div className="member-sub-banner-body">
        <div className="member-sub-banner-headline">{create ? "Create your BitCorn wallet" : "Link your Base wallet"}</div>
        <div>
          Send and receive USDC with other Bitcorn members.{" "}
          {create ? "It's free, and there's no app to install." : "Linking asks your wallet for one signature and costs nothing."}
          {prepay && " You can do it now, while your membership payment confirms."}
        </div>
        <Link className="member-sub-banner-link" to="/stablecoin">
          {create ? "Create your BitCorn wallet" : "Link your Base wallet"} →
        </Link>
      </div>
      <button
        type="button"
        className="btn member-sub-banner-action"
        onClick={() => {
          localStorage.setItem(DISMISSED_KEY, "1");
          setDismissed(true);
        }}
      >
        Not now
      </button>
    </div>
  );
}
