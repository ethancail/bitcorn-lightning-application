// A window over the page, by keyboard: the focus goes into it and stays there,
// Escape closes it, and the focus goes back to what opened it.

import { useEffect, useRef, type RefObject } from "react";

const STOPS = "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary";

/**
 * `card` needs tabIndex -1: it takes the focus itself, so that Enter pressed twice
 * on the button that opened the window presses nothing in it. `step` is what the
 * window shows; a step that takes away the pressed button gives the focus back to
 * the card. `locked`: Escape does nothing now.
 */
export function useDialogKeyboard(card: RefObject<HTMLElement>, { step, locked, onClose }: { step: string; locked: boolean; onClose: () => void }): void {
  const latest = useRef({ locked, onClose });
  latest.current = { locked, onClose };

  // First, so that it still sees what had the focus before the window.
  useEffect(() => {
    const opener = document.activeElement;
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if (!card.current?.contains(document.activeElement)) card.current?.focus({ preventScroll: true });
  }, [card, step]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (latest.current.locked) return;
        e.preventDefault();
        latest.current.onClose();
        return;
      }
      if (e.key !== "Tab" || !card.current) return;
      const stops = [...card.current.querySelectorAll<HTMLElement>(STOPS)];
      const at = document.activeElement as HTMLElement | null;
      const [end, other] = e.shiftKey ? [stops[0], stops[stops.length - 1]] : [stops[stops.length - 1], stops[0]];
      // Between two stops the browser's own order; from the end to the other end, and from anywhere else back in.
      if (at && at !== end && (stops.includes(at) || (at === card.current && !e.shiftKey && other))) return;
      e.preventDefault();
      (other ?? card.current).focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [card]);
}
