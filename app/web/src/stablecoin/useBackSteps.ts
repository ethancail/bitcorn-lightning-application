// The browser's own Back button in a payment form: each screen of the form has a
// place of its own in the browser's history, so Back goes one screen back and not
// off the page with everything that was typed.
//
// Only the screen's number is kept there. The address, the amount and the note stay
// in the form's memory: the browser keeps its history longer than the form lives, and
// an address is never filled in from something saved (SettlementForm.tsx).
//
// The form leads and the history follows: whatever moves the form, a button on the
// page or a refusal, the history is brought to the same number afterwards. Places left
// over from a form that is gone (closed, or the page was loaded again) are passed over.

import { useEffect, useRef } from "react";

const KEY = "bitcornFormStep";
/** Which screen of a form this place in the history is; 0: none, the page itself. */
const here = (): number => (window.history.state as Record<string, number> | null)?.[KEY] ?? 0;

/** The form on the page, there being one at a time. */
let form: { step: number; onBack: (to: number) => boolean; page: string } | null = null;
/** The wallet is being asked: on a phone it is about to take this tab, and a move through the history could stop that. */
let walletBusy = false;
/** Our own move through the history is on its way: the browser makes it later, and tells of it as it does of the member's. */
let moving = false;

/** Bring the history to where the form is, or out of a form that is gone. */
function follow(): void {
  if (moving) return;
  if (!form && walletBusy) return;
  const step = form?.step ?? 0;
  for (let at = here() + 1; at <= step; at++) {
    window.history.pushState({ ...(window.history.state as object | null), [KEY]: at }, "");
  }
  if (here() > step) {
    moving = true;
    window.history.go(step - here());
  }
}

function onPop(): void {
  const ours = moving;
  moving = false;
  if (form && window.location.pathname !== form.page) return; // they left the page
  // Forward isn't followed: a screen is reached by its own button, with its checks.
  if (form && !ours && here() < form.step && form.onBack(here())) return; // it draws itself there
  follow();
}

/**
 * `step`: the screen the form is on, from 1. `onBack`: the member pressed Back; 0 closes
 * the form. It answers false when the form has to stay as it is, and does nothing then.
 */
export function useBackSteps(step: number, onBack: (to: number) => boolean): void {
  const page = useRef(window.location.pathname).current;
  // After every drawing, for the newest onBack. When nothing moved, follow() does nothing.
  useEffect(() => {
    form = { step, onBack, page };
    follow();
  });
  useEffect(() => {
    window.addEventListener("popstate", onPop); // the same function each time, so it is there once
    return () => {
      form = null;
      setTimeout(follow); // after the wallet's state, which can change with the same tap
    };
  }, []);
}

/** For the page the forms are on. `asking`: the wallet is open on something. */
export function usePassOverOldSteps(asking: boolean): void {
  useEffect(() => {
    window.addEventListener("popstate", onPop);
    walletBusy = asking;
    follow();
    return () => { walletBusy = false; };
  }, [asking]);
}
