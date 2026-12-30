// GettingStarted: the numbered start for a new member, in place of the balance's
// buttons and the payments. payments.ts nextStartStep picks the step.

import type { ReactNode } from "react";
import { Tick } from "../../components/icons";

export default function GettingStarted({
  step,
  linkWallet,
  onAddUsdc,
  onGetPaid,
  disabled,
}: {
  step: "link" | "add";
  /** The first step's own controls: however a member gets a wallet. */
  linkWallet: ReactNode;
  onAddUsdc: () => void;
  onGetPaid: () => void;
  disabled: boolean;
}) {
  const linked = step === "add";
  return (
    <section className="panel ops">
      <div className="panel-body">
        <div className="task-h"><h2>{linked ? "Two steps to go" : "Three steps to your first payment"}</h2></div>
        <ol className="steps">
          <li className={linked ? "done" : "now"}>
            <span className="num" aria-hidden>{linked ? <Tick /> : "1"}</span>
            <div>
              <h3>{linked ? "Wallet linked" : "Link your wallet"}</h3>
              {!linked && <div className="b">{linkWallet}</div>}
            </div>
          </li>
          <li className={linked ? "now" : "later"}>
            <span className="num" aria-hidden>2</span>
            <div>
              <h3>Add USDC</h3>
              <div className="b">
                {linked ? (
                  <>
                    <p>
                      Buy it through Coinbase. It goes straight to your wallet. The first time, Coinbase may ask you
                      to verify your identity.
                    </p>
                    <div className="acts">
                      <button type="button" className="btn btn-primary btn-lg" onClick={onAddUsdc} disabled={disabled}>Add USDC</button>
                      <button type="button" className="btn btn-outline btn-lg" onClick={onGetPaid}>Get paid instead</button>
                    </div>
                  </>
                ) : (
                  "Buy it through Coinbase, or have someone pay you."
                )}
              </div>
            </div>
          </li>
          <li className="later">
            <span className="num" aria-hidden>3</span>
            <div>
              <h3>Pay someone</h3>
              <div className="b">{linked ? "You can send once you have USDC." : "Enter their address, check it, send."}</div>
            </div>
          </li>
        </ol>
      </div>
    </section>
  );
}
