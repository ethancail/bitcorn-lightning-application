// While a payment waits on the member's wallet: what to do there, who it pays,
// and how to stop waiting. The states are useSettle.ts's.

import type { ReactNode } from "react";
import { shortAddress } from "../address";
import type { UpgradeChoice } from "../settleFlow";
import type { SettleStep } from "../useSettle";
import { DEFAULT_CHAIN } from "../wagmi";
import { chainName } from "../walletChain";
import { walletHint } from "../walletPrompt";
import AddressInFours from "./AddressInFours";

export default function ApproveInWallet({
  step,
  walletName,
  routerAddress,
  recipient,
  numbers,
  showHint,
  earlierTry,
  onChooseUpgrade,
  onStop,
}: {
  step: SettleStep;
  walletName: string;
  routerAddress: string | undefined;
  recipient: string;
  numbers: ReactNode;
  showHint: boolean;
  /** Said instead of "Nothing has left your wallet yet" when an earlier payment may have gone. */
  earlierTry?: string;
  onChooseUpgrade: (choice: UpgradeChoice) => void;
  onStop: () => void;
}) {
  const checked = step.kind !== "checking" && step.kind !== "switching";
  const now = nowStep(step, walletName, routerAddress, earlierTry !== undefined);
  return (
    <>
      <div className="task-h"><h2 tabIndex={-1} data-task-title>{now.title}</h2></div>
      <div role="status"><ol className="steps">
        <li className={checked ? "done" : "now"}>
          <span className="num" aria-hidden>{checked ? "✓" : "1"}</span>
          <div>
            <h3>{checked ? "Checked" : now.title}</h3>
            <div className="b">{checked ? "Address, balance and network." : now.body}</div>
          </div>
        </li>
        <li className={checked ? "now" : "later"}>
          <span className="num" aria-hidden>2</span>
          <div>
            <h3>{checked ? now.title : `Confirm in ${walletName}`}</h3>
            {checked && (
              <div className="b">
                {now.body}
                {!now.sent && <p><strong>{earlierTry ?? "Nothing has left your wallet yet."}</strong></p>}
                {step.kind === "upgrade_notice" && (
                  <div className="acts">
                    <button type="button" className="btn btn-primary" onClick={() => onChooseUpgrade("one_request")}>
                      Continue in {walletName}
                    </button>
                    {step.twoStepsOffered && (
                      <button type="button" className="btn btn-outline" onClick={() => onChooseUpgrade("two_steps")}>
                        Pay with two confirmations
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </li>
      </ol></div>
      {showHint && <p className="hint">{walletHint(walletName)}</p>}
      <div className="f">
        <div className="lab">To</div>
        <AddressInFours address={recipient} label="Paying" boxed />
      </div>
      {numbers}
      <div className="acts">
        <button type="button" className="btn btn-outline" onClick={onStop}>Stop waiting</button>
      </div>
      <p className="hint">Stopping doesn't cancel a payment you've already approved.</p>
    </>
  );
}

function nowStep(
  step: SettleStep,
  walletName: string,
  routerAddress: string | undefined,
  mayHaveGone: boolean,
): { title: string; body: ReactNode; sent?: boolean } {
  const contract = (
    <>BitCorn's payment contract, <span className="ident">{shortAddress(routerAddress ?? "")}</span></>
  );
  const expected = <>{walletName} will show {contract}, not the person you're paying. That's expected.</>;
  const sent = {
    title: "Waiting for it to go through",
    body: <p>You've approved the payment in {walletName}.</p>,
    sent: true,
  };
  switch (step.kind) {
    case "switching":
      return {
        title: `Approve the switch to ${chainName(DEFAULT_CHAIN.id)} in ${walletName}`,
        body: <p>{chainName(DEFAULT_CHAIN.id)} is the network BitCorn pays on.</p>,
      };
    case "upgrade_notice":
      return {
        title: `${walletName} may ask to upgrade your account first`,
        body: (
          <p>
            It may call this a "smart account".{" "}
            {step.twoStepsOffered
              ? "It lets you approve and pay with one confirmation instead of two."
              : `This payment needs it: it lets you pay with one confirmation, and lets ${walletName} take its fee in USDC.`}{" "}
            Your address stays the same and your USDC stays in it. {mayHaveGone ? "This try sends nothing" : "Nothing is sent"} until
            you confirm in your wallet.
          </p>
        ),
      };
    case "paying":
      return step.sent
        ? sent
        : { title: `Confirm in ${walletName}`, body: <p>One confirmation allows the payment and sends it. {expected}</p> };
    case "approving":
      return step.txHash
        ? { title: "Waiting for the first confirmation to go through", body: <p>{walletName} asks once more after this, to send the payment.</p> }
        : {
            title: `Confirm in ${walletName}, 1 of 2`,
            body: <p>This one allows the payment. The next one sends it. {expected}</p>,
          };
    case "settling":
      return step.txHash
        ? sent
        : {
            title: `Confirm in ${walletName}${step.second ? ", 2 of 2" : ""}`,
            body: <p>This confirmation sends the payment. {expected}</p>,
          };
    default:
      return { title: "Checking", body: <p>{step.kind === "checking" && step.earlier ? "Whether your earlier try went." : "The address, your balance and the network."}</p> };
  }
}
