// Connect the linked wallet in this browser: a connection only, no new
// signature. A new browser or device, a locked MetaMask, or another account
// selected all leave it unconnected. That adds no authority: the linked address
// already came from a SIWE proof, and the send guard refuses any other account
// (submitGuard.ts). A connection to another account is reported, not accepted.

import { useCallback, useRef, useState } from "react";
import { useAccount, useConnect, useDisconnect } from "wagmi";
import { shortAddress } from "./address";
import { linkErrorMessage } from "./linkErrors";
import { useMetaMaskConnector } from "./metaMask";
import { useWalletHint } from "./useWalletHint";
import { WALLET_TIMEOUT_MS, abandonedPromptMessage, isWalletWaitAbandoned, waitForWallet } from "./walletPrompt";

/** Whether the linked wallet is the account connected in this browser. */
export function useLinkedConnected(linkedAddress: string): boolean {
  const { address, isConnected } = useAccount();
  return isConnected && address?.toLowerCase() === linkedAddress.toLowerCase();
}

export function useConnectLinked(linkedAddress: string) {
  const { connectAsync } = useConnect();
  const { connector: activeConnector, isConnected } = useAccount();
  const { disconnectAsync } = useDisconnect();
  const metaMask = useMetaMaskConnector();
  const [connecting, setConnecting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const runRef = useRef<AbortController | null>(null);
  const showHint = useWalletHint(connecting, "connect");

  const reconnect = useCallback(
    async (connector: NonNullable<ReturnType<typeof useMetaMaskConnector>>) => {
      const controller = new AbortController();
      runRef.current = controller;
      setConnecting(true);
      setMessage(null);
      try {
        let address: string | undefined;
        if (isConnected && activeConnector?.id === connector.id) {
          // Already connected to this wallet: ask it which account it is on now.
          const accounts = await waitForWallet(connector.getAccounts(), {
            signal: controller.signal,
            timeoutMs: WALLET_TIMEOUT_MS,
          });
          address = accounts[0];
        }
        if (!address) {
          if (isConnected) await disconnectAsync();
          const result = await waitForWallet(connectAsync({ connector }), {
            signal: controller.signal,
            timeoutMs: WALLET_TIMEOUT_MS,
          });
          address = result.accounts?.[0];
        }
        if (address && address.toLowerCase() !== linkedAddress.toLowerCase()) {
          setMessage(
            `${connector.name} is on account ${shortAddress(address)}, not your linked wallet. ` +
              `Select account ${shortAddress(linkedAddress)} in ${connector.name}, then reconnect.`,
          );
        }
      } catch (err) {
        if (isWalletWaitAbandoned(err)) {
          if (err.reason === "timeout") setMessage(abandonedPromptMessage(err.reason, connector.name));
        } else {
          setMessage(linkErrorMessage(err, connector.name, "Wallet connection failed"));
        }
      } finally {
        runRef.current = null;
        setConnecting(false);
      }
    },
    [activeConnector, connectAsync, disconnectAsync, isConnected, linkedAddress],
  );

  return {
    connecting,
    message,
    showHint,
    connect: () => {
      if (metaMask && !connecting) void reconnect(metaMask);
    },
    cancel: () => runRef.current?.abort(),
  };
}
