// powerlaw-dca R4/R21: the API's pace-aware cap warning, shown on the model
// display and in the Strategy form. Renders nothing when the API sends null.
import type { AutoBuyCapWarning } from "../../api/client";
import { CAP_WARNING_TITLE, capWarningFooter, capWarningLines } from "../../autoBuy/modelView";
import { Icon } from "../icons";

export default function CapWarningNotice({ warning }: { warning: AutoBuyCapWarning | null | undefined }) {
  if (!warning || warning.exceeded.length === 0) return null;
  return (
    <div className="alert warning" data-testid="cap-warning" style={{ marginBottom: 16 }}>
      <span className="alert-icon"><Icon name="warn" /></span>
      <div className="alert-body">
        <div className="alert-type">{CAP_WARNING_TITLE}</div>
        <div className="alert-msg">
          {capWarningLines(warning).map((line) => <div key={line}>{line}</div>)}
          <div style={{ marginTop: 4 }}>{capWarningFooter(warning)}</div>
        </div>
      </div>
    </div>
  );
}
