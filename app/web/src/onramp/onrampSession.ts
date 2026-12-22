// The two clicks of a Coinbase purchase, shared by every buy button.
//
// The first click asks the node for a Coinbase page. The second is a real link
// the member clicks: a window.open after a wait is outside the click, and a
// browser may block it without a word. In between, the page shows where the money
// goes.

import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { onrampErrorMessage } from "./onrampError";

export interface OnrampSession {
  /** Coinbase's page. Single use, and it expires after 5 minutes. */
  url: string;
  /** Where Coinbase delivers. */
  wallet_address: string;
}

/** Coinbase's page works for 5 minutes; stop offering it a little before. */
const SESSION_USABLE_MS = 4.5 * 60_000;

/** The outermost limit: longer than the node's 35 s plus its call to LND
 *  (ONRAMP_SESSION_TIMEOUT_MS in app/api/src/api/coinbase-onramp.ts). */
const REQUEST_TIMEOUT_MS = 45_000;

export type OnrampState<A extends string, S extends OnrampSession> =
  /** `asset` after a cancel: the button to come back to. */
  | { kind: "idle"; asset?: A }
  | { kind: "loading"; asset: A }
  /** `since` is when the request left, so before Coinbase's 5 minutes began. */
  | { kind: "ready"; asset: A; session: S; since: number }
  | { kind: "opened"; asset: A }
  | { kind: "expired"; asset: A }
  | { kind: "error"; asset: A; message: string };

export function useOnrampSession<A extends string, S extends OnrampSession>(
  request: (asset: A, signal: AbortSignal) => Promise<S>,
) {
  const [state, setState] = useState<OnrampState<A, S>>({ kind: "idle" });
  const inFlight = useRef<AbortController | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  /** Set by a step whose control disappears, so focus moves to the next one. */
  const moveFocus = useRef(false);

  useEffect(() => () => inFlight.current?.abort(), []);

  // Each step replaces the control the member just used. Without this, focus
  // falls back to the top of the page. Someone who has moved on is left alone.
  useEffect(() => {
    if (!moveFocus.current || state.kind === "loading") return;
    moveFocus.current = false;
    const root = rootRef.current;
    const at = document.activeElement;
    if (!root || (at && at !== document.body && !root.contains(at))) return;
    root.querySelector<HTMLElement>("[data-onramp-next]")?.focus();
  }, [state]);

  const start = useCallback(
    async (asset: A) => {
      if (inFlight.current) return;
      const controller = new AbortController();
      inFlight.current = controller;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, REQUEST_TIMEOUT_MS);
      const since = Date.now();
      moveFocus.current = true;
      setState({ kind: "loading", asset });
      try {
        const session = await request(asset, controller.signal);
        setState({ kind: "ready", asset, session, since });
      } catch (err) {
        setState({ kind: "error", asset, message: onrampErrorMessage(err, timedOut) });
      } finally {
        clearTimeout(timer);
        inFlight.current = null;
      }
    },
    [request],
  );

  const cancel = useCallback(() => {
    moveFocus.current = true;
    setState((was) => ({ kind: "idle", asset: was.asset }));
  }, []);

  const expire = useCallback((asset: A) => {
    // The link may go while the member is elsewhere on the page.
    const link = rootRef.current?.querySelector("[data-onramp-next]");
    moveFocus.current = !!link && link === document.activeElement;
    setState({ kind: "expired", asset });
  }, []);

  // A timer alone isn't enough: a phone that slept, or a page left in the
  // background, may not have run it. So the clock is read again on return.
  useEffect(() => {
    if (state.kind !== "ready") return;
    const { asset, since } = state;
    const check = () => {
      if (Date.now() - since >= SESSION_USABLE_MS) expire(asset);
    };
    const timer = setTimeout(check, Math.max(0, since + SESSION_USABLE_MS - Date.now()));
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
    };
  }, [state, expire]);

  /** The second click. An expired page is not followed. */
  function follow(event: MouseEvent) {
    if (state.kind !== "ready") return;
    if (Date.now() - state.since >= SESSION_USABLE_MS) {
      event.preventDefault();
      expire(state.asset);
      return;
    }
    moveFocus.current = true;
    setState({ kind: "opened", asset: state.asset });
  }

  return { state, rootRef, start, cancel, follow };
}
