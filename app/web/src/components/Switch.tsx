// A switch between a few choices: one frame, one mark that slides to the
// pressed one (.switch). The choice counts at the press; the mark follows.

import type { CSSProperties, ReactNode } from "react";

export type SwitchOption<T extends string> = { value: T; label: ReactNode };

export default function Switch<T extends string>({ label, options, value, onChange }: {
  /** What is switched, for a screen reader. */
  label: string;
  options: readonly SwitchOption<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  const at = Math.max(0, options.findIndex((o) => o.value === value));
  return (
    <div className="switch" role="group" aria-label={label} style={{ "--n": options.length, "--at": at } as CSSProperties}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}
