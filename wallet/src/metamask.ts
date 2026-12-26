// MetaMask, only to bring its USDC over: this page asks it for an account, for the right network and for one signature. It is asked here, on our own HTTPS
// page, and not on the node's page, which is plain HTTP: whoever alters that one could have it sign money away to themselves.
// What it says isn't believed: the signature has to be that account's, over exactly what is written here.
import { getAddress, hashTypedData, isHex, numberToHex, recoverAddress, size, slice, concatHex, type Address, type Hex } from "viem";
import { CHAIN_ID, NETWORK, USDC } from "./config.ts";
import { Failure } from "./failure.ts";
import { COLLECT_SECONDS, type Action } from "./policy.ts";

interface Provider { isMetaMask?: boolean; request(a: { method: string; params?: unknown[] }): Promise<unknown> }

/** The one that says it is MetaMask, or null: it isn't in this browser. */
export async function findMetaMask(): Promise<Provider | null> {
  let found: Provider | null = null;
  const hear = (e: Event) => {
    const { info, provider } = (e as CustomEvent<{ info: { rdns: string }; provider: Provider }>).detail;
    if (info.rdns === "io.metamask") found = provider;
  };
  addEventListener("eip6963:announceProvider", hear);
  dispatchEvent(new Event("eip6963:requestProvider"));
  await new Promise((r) => setTimeout(r, 200));
  removeEventListener("eip6963:announceProvider", hear);
  const { ethereum } = window as { ethereum?: Provider };
  return found ?? (ethereum?.isMetaMask ? ethereum : null);
}

const ask = async (mm: Provider, method: string, params?: unknown[]): Promise<unknown> => {
  try {
    return await mm.request({ method, params });
  } catch (err) {
    // 4001: the member said no. -32002: it is still waiting for an answer to an earlier question.
    throw new Failure((err as { code?: number }).code === 4902 ? "metamask_network" : "metamask_cancelled", { cause: err });
  }
};

/** The account the member picks in it. */
export async function account(mm: Provider): Promise<Address> {
  const [first] = (await ask(mm, "eth_requestAccounts")) as string[];
  return getAddress(first);
}

/** MetaMask signs only for the network it is on. Moving it there costs nothing. */
async function onOurNetwork(mm: Provider): Promise<void> {
  const chainId = numberToHex(CHAIN_ID);
  if (BigInt((await ask(mm, "eth_chainId")) as Hex) === BigInt(CHAIN_ID)) return;
  await ask(mm, "wallet_switchEthereumChain", [{ chainId }]).catch(async (err) => {
    if (err.code !== "metamask_network") throw err;
    const { chain, publicRpc } = NETWORK;
    await ask(mm, "wallet_addEthereumChain", [{ chainId, chainName: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: [publicRpc], blockExplorerUrls: [chain.blockExplorers.default.url] }]);
  });
}

const TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
} as const;
export const message = (from: Address, to: Address, value: bigint, validBefore: bigint, nonce: Hex) => ({
  domain: { name: NETWORK.usdcName, version: "2", chainId: CHAIN_ID, verifyingContract: USDC }, types: TYPES, primaryType: "ReceiveWithAuthorization" as const,
  message: { from, to, value, validAfter: 0n, validBefore, nonce },
});

/** One signature: this much of its USDC to `to` and nowhere else, once, within half an hour of `now`. That is the network's own time, in seconds: this computer's clock can be wrong, and USDC goes by the network's. */
export async function signOver(mm: Provider, from: Address, to: Address, amount: bigint, now: bigint): Promise<Extract<Action, { kind: "collect" }>> {
  await onOurNetwork(mm);
  const validBefore = now + BigInt(COLLECT_SECONDS);
  const nonce = concatHex(Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => numberToHex(b, { size: 1 })));
  const m = message(from, to, amount, validBefore, nonce);
  const EIP712Domain = [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }];
  const asText = JSON.stringify({ ...m, types: { EIP712Domain, ...TYPES } }, (_, x) => (typeof x === "bigint" ? x.toString() : x));
  const signed = await ask(mm, "eth_signTypedData_v4", [from, asText]);
  return { kind: "collect", from, amount, validBefore, nonce, signature: await plain(signed, hashTypedData(m), from) };
}

/** A plain account's signature over exactly this, in the one form USDC takes it. Anything else would only fail on the network. */
export async function plain(signed: unknown, hash: Hex, from: Address): Promise<Hex> {
  if (!isHex(signed) || size(signed) !== 65) throw new Failure("metamask_signature");
  const last = Number(slice(signed, 64));
  const signature = concatHex([slice(signed, 0, 64), numberToHex(last < 27 ? last + 27 : last, { size: 1 })]);
  const by = await recoverAddress({ hash, signature }).catch(() => null);
  if (by !== from) throw new Failure("metamask_signature");
  return signature.toLowerCase() as Hex;
}
