// Moves the money out of a BitCorn wallet with its 12 words, when none of BitCorn's pages or servers are there any more.
// It needs nothing of BitCorn's: only this file, Node.js, the free package "viem", and any way to the Base network. README.md beside it has the steps.
//   node way-out.mjs
// It asks for the 12 words here, uses them on this computer only, and shows everything before anything moves. Nothing is saved.
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, ExecutionRevertedError, formatEther, formatUnits, getAddress, http, isAddress, isAddressEqual, pad, parseAbi } from "viem";
import { english, mnemonicToAccount } from "viem/accounts";

// Coinbase's Smart Wallet factory v1.1, and Circle's USDC on Base (8453) and on its test network (84532).
const FACTORY = "0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842";
const USDC = { 8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 84532: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" };
const RPC = process.env.BASE_RPC ?? "https://mainnet.base.org";
const factoryAbi = parseAbi(["function getAddress(bytes[] owners, uint256 nonce) view returns (address)"]);
const walletAbi = parseAbi(["function isOwnerAddress(address account) view returns (bool)", "function execute(address target, uint256 value, bytes data) payable"]);
const usdcAbi = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address to, uint256 amount) returns (bool)"]);

/** To the sixth decimal, up: what an exchange lets you send. */
const inEth = (wei) => formatEther(((wei + 999_999_999_999n) / 1_000_000_000_000n) * 1_000_000_000_000n);

const say = (text = "") => console.log(text);
class Stop extends Error {}
const stop = (text) => { throw new Stop(text); };
/** Before the sending. A network that is only too busy to answer has refused nothing. */
const unsent = (err) => stop(err?.walk?.((e) => e instanceof ExecutionRevertedError) ? "The network says that this wouldn't go through. Nothing was sent." : "The network didn't answer. Nothing was sent. Try again in a few minutes.");

let hidden = false;
const screen = new Writable({ write(chunk, _, done) { if (!hidden) process.stdout.write(chunk); done(); } });
// No history: the Up key at the next question would bring the 12 words back, onto the screen.
const rl = createInterface({ input: process.stdin, output: screen, terminal: Boolean(process.stdin.isTTY), historySize: 0 });
const lines = rl[Symbol.asyncIterator]();
const ask = async (question, secret = false) => {
  process.stdout.write(question);
  hidden = secret;
  const { value, done } = await lines.next();
  if (secret) process.stdout.write("\n");
  hidden = false;
  return done ? stop("Stopped. Nothing was sent.") : value.trim();
};

try {
  const reader = createPublicClient({ transport: http(RPC) });
  const id = await reader.getChainId().catch(() => stop("Couldn't reach the Base network. Nothing was sent. Check your internet connection, or give another address for the network (see README.md)."));
  if (!USDC[id]) stop(`That isn't the Base network (it says ${id}). Nothing was sent.`);
  const chain = defineChain({ id, name: id === 8453 ? "Base" : "Base Sepolia (test network)", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
  const client = createPublicClient({ chain, transport: http(RPC) });
  say(`Network: ${chain.name}\n`);

  const words = (await ask("Type your 12 words, with a space between them. They don't show while you type: ", true)).toLowerCase().split(/[\s,.\d]+/).filter(Boolean); // with commas, or with the numbers on the paper, it is the same words
  if (words.length !== 12) stop(`That's ${words.length} ${words.length === 1 ? "word" : "words"}, and there should be 12, all on one line. Nothing was sent. Check them against your paper.`);
  const wrong = words.flatMap((word, i) => (english.includes(word) ? [] : [`word ${i + 1}, “${word}”`]));
  if (wrong.length > 3) stop(`${wrong.length} of these aren't recovery words. Nothing was sent. Check each word against your paper.`);
  if (wrong.length) stop(`Not ${wrong.length === 1 ? "a recovery word" : "recovery words"}: ${wrong.join("; ")}. Nothing was sent. Check against your paper.`);
  const key = mnemonicToAccount(words.join(" "));
  // The wallet's address isn't the words' own: the factory works it out from them.
  const wallet = await client.readContract({ address: FACTORY, abi: factoryAbi, functionName: "getAddress", args: [[pad(key.address)], 0n] });
  if (!(await client.getCode({ address: wallet }))) stop("The network doesn't show a wallet that these words open. Nothing was sent. Check the spelling and the order. If they match your paper, the network may not be showing your wallet right now: try again in a few minutes. If that doesn't help, this paper may be for another wallet.");
  if (!(await client.readContract({ address: wallet, abi: walletAbi, functionName: "isOwnerAddress", args: [key.address] }))) stop(`These words made the wallet ${wallet}, but they were taken off it and don't open it any more. Nothing was sent.`);

  const usdc = USDC[id];
  const units = (a) => client.readContract({ address: usdc, abi: usdcAbi, functionName: "balanceOf", args: [a] });
  const all = await units(wallet);
  say(`\nYour wallet:  ${wallet}\nIn it:        ${formatUnits(all, 6)} USDC\n`);
  if (all === 0n) stop("There is no USDC in it, so there's nothing to move.");

  const typed = await ask("Where should all of it go? Paste the address (it has to take USDC on Base): ");
  if (!isAddress(typed)) stop("That isn't an address, or one of its letters is wrong. Nothing was sent. Copy it again from where you got it.");
  const to = getAddress(typed);
  // To any of these it would be lost, or come straight back.
  if ([wallet, usdc, FACTORY, key.address].some((a) => isAddressEqual(a, to)) || BigInt(to) < 65536n) stop("Don't send it there: it has to be an address of the place you want the money in. Nothing was sent.");

  const call = { account: key, address: wallet, abi: walletAbi, functionName: "execute", args: [usdc, 0n, encodeFunctionData({ abi: usdcAbi, functionName: "transfer", args: [to, all] })] };
  // The network's fee is paid in ETH, by the words' own address. Asked for twice over, and gone on with the half of it: so what was asked for is still enough when it arrives and the price has moved.
  // `prepare: false`: by itself viem first has the network fill in the price, and then a node can turn it down because the ETH isn't there: before anybody was told that it's needed.
  const figures = async () => [await client.estimateContractGas({ ...call, prepare: false }), await client.estimateFeesPerGas(), await client.getBalance({ address: key.address })];
  const readFee = async () => {
    const [estimated, { maxFeePerGas, maxPriorityFeePerGas }, eth] = await figures().catch(unsent);
    const gas = estimated + estimated / 5n;
    // On Base a small part of the fee is for the main Ethereum network, and isn't in the network's figure.
    const enough = gas * maxFeePerGas + 10_000_000_000_000n;
    if (eth < enough) {
      stop(`The network takes a small fee in ETH, and it has to come from this address:\n  ${key.address}\nIt has ${formatEther(eth)} ETH. Send ${inEth(enough * 2n - eth)} ETH to it, on ${chain.name}, then start this again. Nothing was sent.\nSend ETH only, and no USDC: your money isn't at that address.`);
    }
    return { gas, maxFeePerGas, maxPriorityFeePerGas };
  };
  await readFee();

  say(`\nThis moves  ${formatUnits(all, 6)} USDC\nto          ${to}\nIt can't be undone. Compare every letter of the address.\n`);
  if ((await ask("Type YES to send it: ")) !== "YES") stop("Stopped. Nothing was sent.");
  const signer = createWalletClient({ account: key, chain, transport: http(RPC) });
  const fee = await readFee(); // the price now, and not when the question was asked
  const { request } = await client.simulateContract(call).catch(unsent);
  // With the network and the number given too, viem has nothing left to ask, and sends it as it is.
  const nonce = await client.getTransactionCount({ address: key.address, blockTag: "pending" }).catch(unsent);
  const hash = await signer.writeContract({ ...request, ...fee, nonce, chainId: id }).catch(() => stop("The network didn't say that it took it, so it isn't known whether it was sent. Wait a few minutes and start this again: if the wallet is empty then, it went."));
  say(`Sent: ${hash}\nWaiting for the network…`);
  const receipt = await client.waitForTransactionReceipt({ hash }).catch(() => stop(`The network hasn't confirmed it yet, so it may still go through. Look for the line above on basescan.org before you start this again.`));
  if (receipt.status !== "success") stop("The network turned it down. No USDC left your wallet.");
  say(`Done. ${formatUnits(all, 6)} USDC went to ${to}. Your wallet holds ${formatUnits(await units(wallet), 6)} USDC now.`);
} catch (err) {
  say(`\n${err instanceof Stop ? err.message : `Something went wrong: ${err?.shortMessage ?? err?.name}. Look at your wallet's address on basescan.org before you start again.`}`);
  process.exitCode = 1;
} finally {
  rl.close();
}
