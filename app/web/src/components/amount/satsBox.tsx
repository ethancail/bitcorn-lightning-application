// A box that counts in sats, when somebody types dollars into it.
//
// The boxes take digits, commas and spaces. A "$" or a point used to vanish with every
// other character, so "$300" became 300 sats and "300.50" became 30,050. Now such a text
// stays as typed, counts as no amount, and the page says why.
//
// The sentence: Ethan, 2026-12-30.

import { useEffect, useRef, useState } from "react";
import { formatSats } from "./amountDescriptor";

export const meansDollars = (typed: string): boolean => /[$.]/.test(typed);

/** "$300 is about 343,170 sats today." only when that can be worked out: `usdPerBtc` is null without a price. */
export function notSatsLine(typed: string, usdPerBtc: number | null): string {
  const line = "This box counts in sats, not dollars.";
  const bare = typed.replace(/[$,\s]/g, "");
  const usd = /^(\d+\.?\d{0,2}|\.\d{1,2})$/.test(bare) ? Number(bare) : 0;
  if (!usdPerBtc || usd <= 0) return line;
  const digits = /\.\d/.test(bare) ? 2 : 0;
  const shown = usd.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${line} $${shown} is about ${formatSats(Math.round((usd / usdPerBtc) * 100_000_000))} today.`;
}

export function NotSats({ typed, usdPerBtc }: { typed: string; usdPerBtc: number | null }) {
  // With large text the last dialog scrolls, and this would start below what is seen.
  const line = useRef<HTMLDivElement>(null);
  useEffect(() => { line.current?.scrollIntoView?.({ block: "nearest" }); }, []);
  return <div ref={line} className="not-sats" role="alert">{notSatsLine(typed, usdPerBtc)}</div>;
}

/**
 * `typed`: what stands in the box when it isn't sats, or null. `read`: the digits of what was
 * typed, "" when there is no amount in it. An amount set another way (`hasAmount`: a preset,
 * "the most now") takes the place of what was typed.
 */
export function useSatsBox(hasAmount: boolean): { typed: string | null; read: (text: string) => string } {
  const [typed, setTyped] = useState<string | null>(null);
  useEffect(() => { if (hasAmount) setTyped(null); }, [hasAmount]);
  return {
    typed: hasAmount ? null : typed,
    read: (text) => {
      const wrong = meansDollars(text);
      setTyped(wrong ? text : null);
      return wrong ? "" : text.replace(/[^0-9]/g, "");
    },
  };
}
