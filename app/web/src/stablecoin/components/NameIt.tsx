// Give an address a name, in place: in a payment's details, and after paying.

import { useId, useState } from "react";
import type { Names } from "../useNames";
import { Icon } from "../../components/icons";

export default function NameIt({ address, names, place = false, received = false, label }: {
  address: string;
  names: Names;
  place?: boolean;
  /** They paid the member, and the member has never paid them. */
  received?: boolean;
  label?: string;
}) {
  const now = names.of(address);
  const [typed, setTyped] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const id = useId();
  if (typed === null) {
    return <button type="button" className="txt" onClick={() => setTyped(now ?? "")}>{label ?? (now ? "Change the name" : "Give them a name")}</button>;
  }
  return (
    <form
      className="nameit"
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        const wrong = await names.save(address, typed, place);
        setSaving(false);
        setProblem(wrong);
        if (!wrong) setTyped(null);
      }}
    >
      <label className="lab" htmlFor={id}>{place ? "Name for this place" : "What do you call them?"}</label>
      <div className="acts">
        <input id={id} className="in-box" autoFocus autoComplete="off" maxLength={40} value={typed} onChange={(e) => { setTyped(e.target.value); setProblem(null); }} />
        <button type="submit" className="btn btn-outline" disabled={saving || typed.trim() === ""}>Save</button>
        <button type="button" className="btn btn-ghost" onClick={() => { setTyped(null); setProblem(null); }}>Cancel</button>
      </div>
      {received && <p className="hint">Only name them if you know who this is. Anyone can send you a small payment.</p>}
      {problem && <div className="mark warn" role="alert"><i aria-hidden><Icon name="warn" /></i><span>{problem}</span></div>}
    </form>
  );
}
