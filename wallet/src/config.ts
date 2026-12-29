// Every fixed value the window and its server use. Nothing here ever comes from a node page.
import { parseAbi, type Address, type Hex } from "viem";
import { base, baseSepolia } from "viem/chains";

/**
 * THE MAINNET SWITCH. false: the test network only, and chain 8453 is refused by the
 * window and the server. true: Base mainnet only. Real money: Ethan's to turn on, after
 * the independent reviews, in a commit of its own.
 */
export const MAINNET_ON = false;

/**
 * What this browser keeps, for each network apart. A wallet made on the test network isn't there on the main one, and a payment of test money vouches for no address there.
 * What was kept for the other network is neither read nor thrown away.
 */
export const storeName = (name: string): string => (MAINNET_ON ? `${name}-main` : name);

export interface Network {
  chain: typeof base | typeof baseSepolia;
  usdc: Address;
  /** What USDC calls itself in a message signed for it. Not the same on the two networks, and a wrong one makes every signature false. Read from both, 2026-12-24. */
  usdcName: string;
  router: Address;
  /** How Coinbase names the network in a sponsor address. */
  sponsorName: string;
  publicRpc: string;
}

const MAINNET: Network = {
  chain: base, sponsorName: "base", publicRpc: "https://mainnet.base.org",
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", usdcName: "USD Coin", router: "0x72Bc8c93C9b9b606bc0307cf6Ad3a5bf58a1daaf",
};
const TESTNET: Network = {
  chain: baseSepolia, sponsorName: "base-sepolia", publicRpc: "https://sepolia.base.org",
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", usdcName: "USDC", router: "0xF1Bc89974f8520b7f98e7cF0C689a7077aF04c78",
};

/** The one network this build works on. */
export const networkFor = (mainnetOn: boolean): Network => (mainnetOn ? MAINNET : TESTNET);
export const NETWORK = networkFor(MAINNET_ON);
export const CHAIN_ID = NETWORK.chain.id;
export const USDC = NETWORK.usdc;
export const ROUTER = NETWORK.router;

/** Throws on any chain but this build's own. */
export function assertChain(chainId: number, network: Network = NETWORK): void {
  if (chainId !== network.chain.id) throw new Error(`refusing chain ${chainId}: this wallet works on ${network.chain.id} only`);
}

export const ENTRY_POINT: Address = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789";
/** Coinbase Smart Wallet factory v1.1, the one viem uses. Same address on both networks. */
export const FACTORY: Address = "0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842";
/** The factory's own initCodeHash(), fixed because the factory can't change. It lets us work out a wallet's address without asking anyone. */
export const WALLET_CODE_HASH: Hex = "0xa53d9968113cdf38ec78edc985b30bcb1a274ddaa221624c1d15604f70b0761a";

/** What every wallet from that factory looks like on the network: this code, pointing at this contract. */
export const WALLET_CODE: Hex = "0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3";
export const WALLET_CONTRACT: Address = "0x00000110dCdEdC9581cb5eCB8467282f2926534d";
export const WALLET_CONTRACT_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

export const usdcAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);
export const routerAbi = parseAbi([
  "function settle(address recipient, uint256 amount, bytes32 tradeRef)",
  "function quoteFee(uint256 amount) view returns (uint256 fee, uint256 netToRecipient)",
  "function paused() view returns (bool)",
  "function maxTxAmount() view returns (uint256)",
  "function dailyVolumeCap() view returns (uint256)",
  "function currentWindowVolume() view returns (uint256)",
]);
export const walletAbi = parseAbi([
  "struct Call { address target; uint256 value; bytes data; }",
  "function executeBatch(Call[] calls) payable",
  "function addOwnerPublicKey(bytes32 x, bytes32 y)",
  "function removeOwnerAtIndex(uint256 index, bytes owner)",
  "function ownerAtIndex(uint256 index) view returns (bytes)",
  "function nextOwnerIndex() view returns (uint256)",
]);
export const factoryAbi = parseAbi(["function createAccount(bytes[] owners, uint256 nonce) payable returns (address)"]);
export const entryPointAbi = parseAbi([
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
]);
/** Multicall3: several reads in one call, so all of one block. At the same address on both networks (read from both, 2026-12-26). The server reads with it, the window doesn't. */
export const MULTICALL: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
export const multicallAbi = parseAbi([
  "function aggregate((address target, bytes callData)[] calls) returns (uint256 blockNumber, bytes[] returnData)",
  "function getChainId() view returns (uint256)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
]);
