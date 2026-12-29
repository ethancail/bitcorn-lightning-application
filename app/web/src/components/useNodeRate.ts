// The node's own Bitcoin price for a dashboard, read again every minute. One
// reading for the whole page, so the price tile, the dollars and the no-price
// notice can't disagree. A failed read keeps the last good price until it is too
// old (membership/heldRate.ts).
//   undefined — loading; null — no price to be had; a rate — the server's.

import { useCallback, useEffect, useState } from "react";
import { api, type ExchangeRate } from "../api/client";
import { holdRate } from "./membership/heldRate";

export function useNodeRate(): { rate: ExchangeRate | null | undefined; reload: () => void } {
  const [rate, setRate] = useState<ExchangeRate | null | undefined>(undefined);
  const reload = useCallback(() => {
    api.getExchangeRate().then(setRate).catch(() => setRate((prev) => holdRate(prev, Date.now())));
  }, []);
  useEffect(() => {
    reload();
    const id = setInterval(reload, 60_000);
    return () => clearInterval(id);
  }, [reload]);
  return { rate, reload };
}
