// The treasury's Channels page: what closing each channel really cost, and who
// paid. The figure comes with a finished close; until then, "not known yet".

import { useEffect, useState } from "react";
import { api, resolveContactName, type ClosedChannel, type Contact } from "../api/client";
import { formatSats } from "./amount/amountDescriptor";

function feeText(c: ClosedChannel): string {
  if (c.fee_sats != null) return formatSats(c.fee_sats);
  return c.confirmed ? "Not known" : "Not known yet";
}

/** `refreshKey`: read again when it changes (the page's channels, after a close). */
export function ClosedChannelsPanel({ contacts, refreshKey }: { contacts: Contact[]; refreshKey: unknown }) {
  const [closed, setClosed] = useState<ClosedChannel[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api.getClosedChannels()
      .then((rows) => { setClosed(rows); setFailed(false); })
      .catch(() => setFailed(true));
  }, [refreshKey]);

  if (closed?.length === 0 || (closed === null && !failed)) return null;
  return (
    <div className="panel ops fade-in" style={{ marginTop: 16 }}>
      <div className="panel-header">
        <span className="panel-title"><span className="icon">×</span>Closed Channels</span>
      </div>
      <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <p className="text-dim" style={{ fontSize: "0.75rem", margin: 0 }}>
          The network fee each close really cost. It's known once the close is confirmed.
        </p>
        {closed === null && <div style={{ fontSize: "0.8125rem" }}>Couldn't read the closed channels. Reload the page to try again.</div>}
        {closed?.map((c, i) => {
          const name = resolveContactName(c.peer_pubkey, contacts);
          return (
            <div
              key={c.closing_txid ?? `${c.peer_pubkey}-${i}`}
              style={{
                display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12,
                padding: "8px 12px", background: "var(--bg-3)", border: "1px solid var(--border)", borderRadius: 6,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div className="ident" style={{ fontSize: "0.875rem", fontWeight: 500 }}>{name}</div>
                <div style={{ fontFamily: "var(--mono)", fontSize: "0.6875rem", color: "var(--text-3)" }}>
                  {formatSats(c.capacity_sat)}
                  {!c.confirmed ? " · closing" : c.closed_at != null ? ` · ${new Date(c.closed_at).toLocaleDateString()}` : ""}
                </div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div className="closed-channel-fee" style={{ fontFamily: "var(--mono)", fontSize: "0.875rem" }}>{feeText(c)}</div>
                {c.paid_by && (
                  <div style={{ fontSize: "0.6875rem", color: "var(--text-3)" }}>
                    {c.confirmed ? "paid" : "to be paid"} by {c.paid_by === "us" ? "BitCorn" : name}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
