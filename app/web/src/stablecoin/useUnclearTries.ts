// The payments MetaMask was asked for in this browser that may have gone (unclearTries.ts), read again when one changes.

import { useEffect, useReducer } from "react";
import { PENDING_CHANGED_EVENT } from "./pendingStore";
import { unclearTries, type UnclearTry } from "./unclearTries";

export function useUnclearTries(memberPubkey: string | null): UnclearTry[] {
  const [, readAgain] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    window.addEventListener(PENDING_CHANGED_EVENT, readAgain);
    window.addEventListener("storage", readAgain); // another tab
    return () => {
      window.removeEventListener(PENDING_CHANGED_EVENT, readAgain);
      window.removeEventListener("storage", readAgain);
    };
  }, []);
  return memberPubkey === null ? [] : unclearTries(memberPubkey);
}
