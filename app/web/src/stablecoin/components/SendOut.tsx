// USDC straight from the BitCorn wallet to an address, with no BitCorn fee: the
// member's way to move their own money out, to a Coinbase account for one. Not a
// payment through BitCorn, so it has no reference and never shows in the payments.

import { useState } from "react";
import { formatUsdc, formatUsdcGrouped, parseUsdcAmount, withoutThousandsCommas } from "../contract";
import { isAddressLike } from "../submitGuard";
import type { BitcornWallet } from "../useBitcornWallet";
import AddressInFours from "./AddressInFours";

export default function SendOut({ wallet, address, balanceUnits, onClose }: {
  wallet: BitcornWallet;
  address: string;
  balanceUnits: bigint | null;
  onClose: () => void;
}) {
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const units = parseUsdcAmount(withoutThousandsCommas(amount));
    if (!isAddressLike(to)) return setProblem("That isn't a full address. It starts with 0x and has 42 characters.");
    if (units === null || units === 0n) return setProblem("Amount must be a positive USDC value (up to 6 decimals).");
    if (balanceUnits !== null && units > balanceUnits) return setProblem(`You have ${formatUsdcGrouped(balanceUnits)} USDC. Nothing was sent.`);
    if (wallet.start({ type: "send", address: address as `0x${string}`, recipient: to.trim() as `0x${string}`, amount: units.toString() })) onClose();
    else setProblem("Your BitCorn wallet is still open on something else. Finish that or close it first. Nothing was sent.");
  }

  return (
    <form className="stablecoin-form sc-task" onSubmit={submit}>
      <p>This sends USDC straight to an address, like your Coinbase account. BitCorn takes no fee, and it doesn't show in your payments.</p>
      <div className="f">
        <label htmlFor="sc-out-to">To</label>
        <textarea
          id="sc-out-to" className="in-box" rows={2} spellCheck={false} autoComplete="off" autoCapitalize="off"
          placeholder="Their USDC address on Base. It starts with 0x"
          value={to} onChange={(e) => { setTo(e.target.value.replace(/\s+/g, "")); setProblem(null); }}
        />
        {isAddressLike(to) && <AddressInFours address={to} label="Sending to" />}
      </div>
      <div className="f">
        <label htmlFor="sc-out-amount">
          <span>How much?</span>
          {balanceUnits !== null && (
            <button type="button" className="txt" onClick={() => setAmount(formatUsdc(balanceUnits))}>All of it</button>
          )}
        </label>
        <div className="amt-in">
          <input id="sc-out-amount" className="in-box" inputMode="decimal" autoComplete="off" placeholder="0.00" value={amount} onChange={(e) => { setAmount(e.target.value); setProblem(null); }} />
          <span>USDC</span>
        </div>
      </div>
      {problem && <div className="mark warn" role="alert"><i aria-hidden>⚠</i><span>{problem}</span></div>}
      <div className="acts">
        <button type="submit" className="btn btn-primary" disabled={to === "" || amount.trim() === ""}>Next: check it in my wallet</button>
        <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}
