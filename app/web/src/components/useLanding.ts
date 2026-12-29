import { useEffect, useRef, type RefObject } from "react";

// How long a deep link keeps re-landing its field while the page above it is
// still loading. Generous because the panels above wait on the treasury's
// Worker round-trip on a real node. The re-landing and this 10s window:
// ACCEPTED as in scope — Ethan, 2026-09-29.
export const LANDING_WINDOW_MS = 10_000;
// Anything the member does themselves ends the re-landing.
const MEMBER_INPUT_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/**
 * A deep link into Settings: bring `target` into view and focus it, once for
 * each value of `landing` (null: no link brought the member here). Give a
 * landing only once the panel has drawn its field, so a "Loading…" line above
 * it has already collapsed and cannot move it afterwards.
 *
 * scrollIntoView, as in Liquidity.tsx's row select, scrolls whichever ancestor
 * actually scrolls — .main-content, which the router does not reset between
 * routes — by the field's CURRENT offset, so whatever scrollTop the previous
 * page left behind doesn't matter. Instant, not smooth: this is a page landing.
 * "center", not the precedent's "nearest": nearest leaves the field on the
 * bottom edge, where any growth above pushes it straight off screen.
 *
 * One scroll is not enough. The panels above (subscription, auto-pay) load on
 * their own reads; measured in a browser at 500×700, when they finished after
 * the name read they grew ~970px and left the focused field far below the fold.
 * So re-land whenever the page holding `panel` changes size, until the member
 * does anything themselves (never fight them) or the window closes. The
 * teardown lives in a ref, not the effect's cleanup: the caller's `landing` may
 * come and go with its reads, and the landing must outlive that.
 */
export function useLanding(
  landing: string | null,
  panel: RefObject<HTMLElement>,
  target: () => HTMLElement | null | undefined,
): void {
  const landed = useRef<string | null>(null);
  const stopLanding = useRef<(() => void) | null>(null);
  useEffect(() => () => stopLanding.current?.(), []);
  useEffect(() => {
    if (landing === null || landed.current === landing) return;
    const field = target();
    if (!field) return;
    landed.current = landing;
    stopLanding.current?.();
    field.focus({ preventScroll: true });
    const land = () => field.scrollIntoView({ block: "center" });
    land();

    const page = panel.current?.parentElement;
    if (!page || typeof ResizeObserver === "undefined") return; // jsdom has none
    const watch = new ResizeObserver(land);
    watch.observe(page);
    const stop = () => {
      watch.disconnect();
      clearTimeout(timer);
      for (const t of MEMBER_INPUT_EVENTS) window.removeEventListener(t, stop, true);
      stopLanding.current = null;
    };
    const timer = setTimeout(stop, LANDING_WINDOW_MS);
    for (const t of MEMBER_INPUT_EVENTS) window.addEventListener(t, stop, { capture: true, passive: true });
    stopLanding.current = stop;
  }, [landing]); // eslint-disable-line react-hooks/exhaustive-deps -- `target` is read once, when it lands
}
