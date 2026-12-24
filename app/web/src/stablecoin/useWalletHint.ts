import { useEffect, useState } from "react";
import { WALLET_HINT_AFTER_MS } from "./walletPrompt";

/** True once `active` has stayed true for WALLET_HINT_AFTER_MS (resets with `key`). */
export function useWalletHint(active: boolean, key: string): boolean {
  const [show, setShow] = useState(false);
  useEffect(() => {
    setShow(false);
    if (!active) return;
    const id = setTimeout(() => setShow(true), WALLET_HINT_AFTER_MS);
    return () => clearTimeout(id);
  }, [active, key]);
  return show;
}
