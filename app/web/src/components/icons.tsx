// The app's icons, in one style: a 24-unit square, a line of 1.75, round ends,
// the colour of the words beside them. They say nothing by themselves, so all
// are hidden from a screen reader; a button with only an icon has a label.

import type { ReactNode } from "react";

const PATHS = {
  home: <><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9v11h14V9" /><path d="M10 20v-6h4v6" /></>,
  bitcoin: <><circle cx="12" cy="12" r="9" /><path d="M9.5 8h3.6a2 2 0 0 1 0 4H9.5zM9.5 12h4.1a2 2 0 0 1 0 4H9.5zM9.5 8v8M11.2 6.4V8M13.2 6.4V8M11.2 16v1.6M13.2 16v1.6" /></>,
  into: <><path d="M12 3v12M7.5 10.5 12 15l4.5-4.5" /><path d="M4 16v4h16v-4" /></>,
  outOf: <><path d="M12 15V3M7.5 7.5 12 3l4.5 4.5" /><path d="M4 16v4h16v-4" /></>,
  dollar: <><circle cx="12" cy="12" r="9" /><path d="M14.8 9.2c-.4-1-1.5-1.5-2.8-1.5-1.6 0-2.8.8-2.8 2.1 0 3 5.8 1.4 5.8 4.4 0 1.3-1.3 2.1-3 2.1-1.5 0-2.6-.6-3-1.7M12 6v12" /></>,
  repeat: <><path d="M4 11a8 8 0 0 1 13.7-4.7L20 8.5M20 4v4.5h-4.5" /><path d="M20 13a8 8 0 0 1-13.7 4.7L4 15.5M4 20v-4.5h4.5" /></>,
  chart: <><path d="M4 4v16h16" /><path d="m7.5 14.5 4-4.5 3 2.5L20 6.5" /></>,
  sunrise: <path d="M3 18h18M6.5 18a5.5 5.5 0 0 1 11 0M12 5v3.5M4.9 10.4l1.9 1.9M19.1 10.4l-1.9 1.9" />,
  people: <><circle cx="9" cy="8.5" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 5.3a3.5 3.5 0 0 1 0 6.4M18 14.3a6.5 6.5 0 0 1 3.5 5.7" /></>,
  person: <><circle cx="12" cy="8" r="4" /><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0" /></>,
  sliders: <><path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2.2" /><circle cx="9" cy="17" r="2.2" /></>,
  bolt: <path d="M13 3 5 13.5h6L10.5 21 19 10.5h-6z" />,
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />,
  bothWays: <path d="M4 8h14M14.5 4.5 18 8l-3.5 3.5M20 16H6M9.5 12.5 6 16l3.5 3.5" />,
  network: <><circle cx="12" cy="5.5" r="2.5" /><circle cx="5.5" cy="18" r="2.5" /><circle cx="18.5" cy="18" r="2.5" /><path d="M10.8 7.7 6.7 15.8M13.2 7.7l4.1 8.1M8 18h8" /></>,
  drop: <path d="M12 3.5s6 6.3 6 10.7a6 6 0 0 1-12 0c0-4.4 6-10.7 6-10.7z" />,
  pen: <path d="M4 20h4L19.5 8.5a2.8 2.8 0 0 0-4-4L4 16zM13.5 6.5l4 4" />,
  menu: <path d="M3 6h18M3 12h18M3 18h18" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  down: <path d="M5.5 9l6.5 6.5L18.5 9" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 6.5V12l3.5 2.3" /></>,
  warn: <><path d="M12 3.5 21.5 20h-19z" /><path d="M12 10v4.5M12 17.2v.1" /></>,
  stop: <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6M15 9l-6 6" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5.5M12 7.6v.1" /></>,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}

/** The check. `drawn`: it draws itself, for a step that became done just now. */
export function Tick({ drawn = false }: { drawn?: boolean }) {
  return (
    <svg className={drawn ? "ic tick is-drawn" : "ic tick"} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path pathLength="1" d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}
