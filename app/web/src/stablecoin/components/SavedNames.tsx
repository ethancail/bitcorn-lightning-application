// The names the member has given to addresses, under Manage.

import { useState } from "react";
import { shortAddress, withCapitals } from "../address";
import type { Names } from "../useNames";
import NameIt from "./NameIt";
import { Icon } from "../../components/icons";

export default function SavedNames({ names }: { names: Names }) {
  const [problem, setProblem] = useState<string | null>(null);
  if (names.list.length === 0) return null;
  return (
    <details>
      <summary className="txt">Names you've saved ({names.list.length})</summary>
      <ul className="pays">
        {names.list.map((n) => (
          <li key={n.address}>
            <div>
              <div className="t">{n.name}</div>
              <div className="s"><span className="ident">{shortAddress(withCapitals(n.address))}</span>{n.place && <span>Where you move money</span>}</div>
              <div className="s">
                <NameIt address={n.address} names={names} place={n.place} />
                <button type="button" className="txt" aria-label={`Remove ${n.name}`} onClick={() => void names.remove(n.address).then(setProblem)}>Remove</button>
              </div>
            </div>
          </li>
        ))}
      </ul>
      {problem && <div className="mark warn" role="alert"><i aria-hidden><Icon name="warn" /></i><span>{problem}</span></div>}
    </details>
  );
}
