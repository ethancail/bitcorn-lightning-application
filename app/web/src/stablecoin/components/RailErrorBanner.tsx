// RailErrorBanner: this browser can't reach the node's API at all.
//
// The one backend error the page can meet (spec amendment §9, revised
// 2026-05-27). A Worker problem is not one: the API answers from its cache, so
// that shows as age (StaleBanner).

import { Icon } from "../../components/icons";

export default function RailErrorBanner({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="alert-in amber" role="alert">
      <i aria-hidden><Icon name="warn" /></i>
      <div>
        This page can't reach your node, so sending is off. Your USDC isn't affected.
        <br />
        <button type="button" className="btn btn-outline" onClick={onRetry}>Try again</button>
      </div>
    </div>
  );
}
