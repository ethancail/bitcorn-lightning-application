// The send with the BitCorn wallet: useSettle.ts's place, for a member whose
// linked wallet is one. The wallet has no ETH check and no fee of its own: BitCorn
// pays the network fee.
//
// The checks run while the member types the amount and not on "Pay", because the
// wallet has to be opened by the tap itself: browsers block a window opened
// later. They are the MetaMask flow's own (settleFlow.ts), sanctions first and
// failing closed. The wallet's window and its server check everything again.
// Once the wallet is asked, the page's trip panel takes over (WalletTripPanel.tsx).

import { useCallback, useRef, useState } from "react";
import { usePublicClient } from "wagmi";
import { stablecoinApi } from "./client";
import { ERC20_ABI, SETTLEMENT_ROUTER_ABI, USDC_ADDRESS_BY_CHAIN } from "./contract";
import { checkForBitcornWallet } from "./settleFlow";
import { validateSettlementSubmit } from "./submitGuard";
import type { SettleInput, SettleStep, Sender, SenderOptions } from "./useSettle";
import { DEFAULT_CHAIN } from "./wagmi";

export const BUSY = "Your wallet is still open on something else. Finish that or close it first. Nothing was sent.";

export function useBitcornSettle({ registeredWalletAddress, subscriptionStatus, routerAddress, isPaused, railLoopHasRun, bitcorn, onAsked, recipientName }: SenderOptions): Sender {
  const client = usePublicClient({ chainId: DEFAULT_CHAIN.id });
  const usdcAddress = USDC_ADDRESS_BY_CHAIN[DEFAULT_CHAIN.id];
  const [step, setStep] = useState<SettleStep>({ kind: "idle" });
  const [ready, setReady] = useState(false);
  const latest = useRef(0);

  const guard = useCallback(
    (input: { recipient: string; amount: string }) =>
      validateSettlementSubmit({
        subscriptionStatus, registeredWalletAddress, usdcAddress, routerAddress, isPaused, railLoopHasRun,
        // Nothing is connected in this browser: the wallet's window opens the linked one, or refuses.
        walletAddress: registeredWalletAddress,
        recipient: input.recipient, amount: input.amount, hasPublicClient: client != null, chainId: DEFAULT_CHAIN.id,
      }),
    [client, isPaused, railLoopHasRun, registeredWalletAddress, routerAddress, subscriptionStatus, usdcAddress],
  );

  const atCheckScreen = useCallback(async (input: { recipient: string; amount: string }) => {
    const mine = ++latest.current;
    setReady(false);
    const checked = guard(input);
    if (!checked.ok) return setStep({ kind: "error", message: checked.message, notSent: true });
    const { recipientAddress, amountUnits, usdcAddress: usdc, routerAddress: router, walletAddress: wallet } = checked;
    const limit = (functionName: "maxTxAmount" | "dailyVolumeCap" | "currentWindowVolume") =>
      client!.readContract({ address: router, abi: SETTLEMENT_ROUTER_ABI, functionName }) as Promise<bigint>;
    const refused = await checkForBitcornWallet(amountUnits, {
      screen: () => stablecoinApi.screen({ recipient_address: recipientAddress, sender_address: wallet, amount_units: amountUnits.toString() }),
      readUsdcBalance: () => client!.readContract({ address: usdc, abi: ERC20_ABI, functionName: "balanceOf", args: [wallet] }) as Promise<bigint>,
      readPaymentLimit: () => limit("maxTxAmount"),
      readLeftToday: async () => {
        const [cap, used] = await Promise.all([limit("dailyVolumeCap"), limit("currentWindowVolume")]);
        return cap > used ? cap - used : 0n;
      },
    });
    if (mine !== latest.current) return; // the member has changed something since
    if (refused) setStep({ kind: "error", message: refused.message, notSent: true, fix: refused.fix });
    else setReady(true);
  }, [client, guard]);

  const submit = useCallback(async (input: SettleInput) => {
    const checked = guard(input);
    if (!checked.ok) return setStep({ kind: "error", message: checked.message, notSent: true });
    if (!ready || !bitcorn || !input.tradeRef) return;
    const asked = bitcorn.start({
      type: "pay", address: checked.walletAddress, recipient: checked.recipientAddress, amount: checked.amountUnits.toString(), tradeRef: input.tradeRef,
      ...(recipientName ? { name: recipientName } : {}), ...(input.alike ? { alike: input.alike } : {}),
    }, input.reference);
    if (asked) onAsked?.();
    else setStep({ kind: "error", message: BUSY, notSent: true });
  }, [bitcorn, guard, onAsked, ready, recipientName]);

  return {
    step, ready, guard, submit, atCheckScreen,
    waiting: false, showHint: false, walletName: "Your BitCorn wallet", walletAddsFee: false,
    clear: () => { latest.current++; setReady(false); setStep({ kind: "idle" }); },
    retrySwitch: async () => {}, stop: () => {}, chooseUpgrade: () => {},
  };
}
