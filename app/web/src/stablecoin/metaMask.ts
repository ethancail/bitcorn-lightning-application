// Which connected wallet is MetaMask: the one wallet known to take its own fee in
// USDC when it holds no ETH (settleFlow.ts rule 1a; the fee study of 2026-12-22).

import { useConnect } from "wagmi";

export const METAMASK_DOWNLOAD_URL = "https://metamask.io/download/";

/** `io.metamask`: the extension found by the browser's own wallet discovery. */
const METAMASK_IDS = new Set(["metaMaskSDK", "metaMask", "io.metamask", "io.metamask.mobile"]);

export function isMetaMask(connector: { id: string } | undefined): boolean {
  return connector !== undefined && METAMASK_IDS.has(connector.id);
}

/** The connector behind "Link MetaMask" and "Connect MetaMask to send". */
export function useMetaMaskConnector() {
  const { connectors } = useConnect();
  return connectors.find((c) => c.id === "metaMaskSDK" || c.id === "metaMask" || c.type === "metaMask");
}
