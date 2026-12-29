// The wallet against the real contracts, through the real server, without a browser: a
// local copy of this build's network with a mock sponsor. Also reads the live networks once.
//   node checks/chain.ts        (needs Foundry)
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { createPublicClient, createWalletClient, domainSeparator, encodeFunctionData, formatEther, http, pad, parseAbi, parseEther, toHex, type Address } from "viem";
import { english, generateMnemonic, generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { assertWhole, openWithWords, prepare, readOwners, settle, sign, signLink, submit, toRemove, type Server, type Wallet, type Way } from "../src/account.ts";
import { CHAIN_ID, FACTORY, NETWORK, networkFor, USDC, usdcAbi } from "../src/config.ts";
import { asFailure, Failure } from "../src/failure.ts";
import { signOver } from "../src/metamask.ts";
import { assertPossible, readQuote, wasCollected, type MoneyAction } from "../src/money.ts";
import { build, walletAddress, type Action } from "../src/policy.ts";
import { clientFor, PUBLIC_RPC, startFork } from "../local/fork.ts";
import { chainAt } from "../local/serve.ts";
import { askTicket, treasury } from "../local/member.ts";
import { loadSiwe } from "../local/siwe.ts";
import { gasUsed, startSponsor } from "../local/sponsor.ts";
import { startWorker } from "../local/worker.ts";
import { softPasskey } from "./softkey.ts";

const SELLER: Address = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
let failed = 0;
const show = (name: string, ok: boolean, detail: unknown = "") => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : `  [${detail}]`}`); };
const code = (p: Promise<unknown>) => p.then(() => "accepted", (e) => asFailure(e).code);

const starters = Array.from({ length: 3 }, () => privateKeyToAccount(generatePrivateKey()).address);
const factoryAbi = parseAbi(["function getAddress(bytes[] owners, uint256 nonce) view returns (address)", "function createAccount(bytes[] owners, uint256 nonce) payable returns (address)"]);
const live = await Promise.all(starters.map((s) => clientFor(PUBLIC_RPC).readContract({ address: FACTORY, abi: factoryAbi, functionName: "getAddress", args: [[pad(s)], 0n] })));
show("the address we work out ourselves is the live factory's own answer", live.every((a, i) => a === walletAddress(starters[i])));

const fork = await startFork(8756);
const mock = await startSponsor(fork.url);
/** Set to have the next operation run out of gas while it runs. */
let starve = false;
const treasurer = treasury();
const worker = await startWorker({
  chain: chainAt(fork.url),
  async sponsor(method, params) {
    const answer = await mock(method, params) as Record<string, unknown>;
    if (method !== "eth_estimateUserOperationGas" || !starve) return answer;
    starve = false;
    return { ...answer, callGasLimit: toHex(30_000) };
  },
}, { bindings: { SUBSCRIPTION_PUBLIC_KEY: treasurer.publicKey } });
try {
  const { client } = fork;
  await fork.setFee(25);
  let members = 0;
  const newMember = () => treasurer.token(`02${(++members).toString(16).padStart(64, "0")}`);
  const post = async (path: string, body: unknown) => {
    const r = await worker.mf.dispatchFetch(`https://wallet.test${path}`, { method: "POST", headers: { origin: "https://wallet.test", "cf-connecting-ip": "203.0.113.1" }, body: JSON.stringify(body) });
    const answer = await r.json();
    if (!r.ok) throw new Failure(answer.error);
    return answer;
  };
  /** Each asked for by another member, so that no day of theirs runs out here. */
  const prepareFor = async (op: Parameters<Server["prepare"]>[0]) => post("/sponsor/prepare", { ...op, ticket: (await askTicket(worker.mf.dispatchFetch.bind(worker.mf), op.initCode === "0x" ? op.sender : null, newMember())).ticket });
  const server: Server = { prepare: prepareFor, send: (op) => post("/sponsor/send", op), status: (sent) => post("/sponsor/status", sent) };
  const run = async (w: Wallet, a: Action) => { const { op, sent } = await sign(client, await prepare(client, server, w, a)); return submit(server, op, sent, 20_000); };
  /** One that runs and fails. The server says so when that is half a minute old, and here time only goes by when we let it. */
  const fails = async (w: Wallet, a: Action) => {
    const { op, sent } = await sign(client, await prepare(client, server, w, a));
    return code(submit({ ...server, async send(o) { const r = await server.send(o); await fork.wait(31); return r; } }, op, sent, 20_000));
  };
  const usdc = (a: Address) => client.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [a] });
  const pay = (amount: bigint, recipient = SELLER): MoneyAction => ({ kind: "pay", recipient, amount, tradeRef: toHex(1, { size: 32 }) });
  const withPasskey = async (address: Address, signer = softPasskey(), way: Way = "words") => ({ address, signer, way, ownerIndex: Number((await readOwners(client, address))!.find((o) => o.owner === signer.publicKey)?.index ?? 1) }) satisfies Wallet;

  // Words
  const words = generateMnemonic(english);
  const starter = mnemonicToAccount(words);
  const address = walletAddress(starter.address);
  const key = softPasskey();
  await run({ address, signer: starter, ownerIndex: 0, way: "words" }, { kind: "create", starter: starter.address, passkey: key.publicKey, backup: null });
  const createGas = gasUsed.at(-1);
  const wallet = await withPasskey(address, key);
  await assertWhole(client, wallet);
  show("made: on the network at once, with the words and the passkey on it", (await readOwners(client, address))!.length === 2, `gas ${createGas}`);
  show("a new wallet, its words typed in: opens with nothing else", (await openWithWords(client, `  ${words.toUpperCase()} `)).address === address);

  // Link, by the app's own check
  const siwe = await loadSiwe();
  const link = async (w: Wallet) => {
    const [now, nonce, member, page] = [Date.now(), siwe.newNonce(), `02${"ab".repeat(32)}`, "http://umbrel.local:3200"];
    const message = siwe.buildSiweMessage({ memberPubkey: member, walletAddress: address, domain: new URL(page).host, uri: page, chainId: CHAIN_ID, nonce, issuedAtMs: now, expiresAtMs: now + 60_000 });
    const out = await siwe.verifySiwe({ message, signature: await signLink(client, w, message), expectedDomain: new URL(page).host, expectedUri: page, expectedChainId: CHAIN_ID, expectedMemberPubkey: member, expectedWalletAddress: address.toLowerCase(), expectedNonce: nonce, baseRpcUrl: fork.url });
    return out.ok ? "accepted" : out.reason;
  };
  const stranger: Wallet = { ...wallet, signer: softPasskey() };
  show("the app's own link check accepts it, and refuses another passkey", (await link(wallet)) === "accepted" && (await link(stranger)) === "signature_invalid");

  // Money
  await fork.giveUsdc(address, 100_000_000n);
  const before = await usdc(SELLER);
  const quote = await readQuote(client, pay(10_000_000n));
  await run(wallet, pay(10_000_000n));
  show("paid through the router: the seller got what the window would show", (await usdc(SELLER)) - before === quote.net && quote.net === 9_975_000n && (await usdc(address)) === 90_000_000n, `gas ${gasUsed.at(-1)}`);
  await run(wallet, { kind: "send", recipient: SELLER, amount: 10_000_000n });
  show("sent straight to an address, with no fee", (await usdc(SELLER)) - before === quote.net + 10_000_000n, `gas ${gasUsed.at(-1)}`);
  show("the wallet never held any ETH", (await client.getBalance({ address })) === 0n);
  const thief = await code(run(stranger, pay(1_000_000n)));
  show("another passkey can't pay", thief !== "accepted", thief);
  const [tooMuch, short] = [await fails(wallet, pay(500_000_000n)), await code(assertPossible(client, address, pay(500_000_000n)))];
  show("more than it holds: named before asking, and moves nothing if tried anyway", short === "too_little_usdc" && tooMuch === "reverted" && (await usdc(address)) === 80_000_000n, `${short}, ${tooMuch}`);
  const listed = await code(run(wallet, { kind: "send", recipient: `0x${"de".repeat(20)}`, amount: 1n }));
  show("a listed address is refused", listed === "recipient_listed", listed);

  // Money brought over from MetaMask: a plain account with USDC and no ETH at all
  const old = privateKeyToAccount(generatePrivateKey());
  await fork.giveUsdc(old.address, 7_005_678n);
  const metaMask = { request: async ({ method, params }: { method: string; params?: unknown[] }) => {
    if (method === "eth_chainId") return toHex(CHAIN_ID);
    if (method === "eth_signTypedData_v4") { const { domain, types: { EIP712Domain: _, ...types }, primaryType, message } = JSON.parse(params![1] as string); return old.signTypedData({ domain, types, primaryType, message }); }
    throw new Error(method);
  } };
  const wasIn = await usdc(address);
  const bring = await signOver(metaMask, old.address, address, 7_005_678n, (await client.getBlock()).timestamp);
  const thiefs = createWalletClient({ account: ((await client.request({ method: "eth_accounts" as never })) as Address[])[3], chain: NETWORK.chain, transport: http(fork.url) });
  const { r, s, v } = { r: `0x${bring.signature.slice(2, 66)}`, s: `0x${bring.signature.slice(66, 130)}`, v: Number(`0x${bring.signature.slice(130)}`) } as const;
  const front = (to: Address) => client.simulateContract({ account: thiefs.account, address: USDC, abi: usdcAbi, functionName: "receiveWithAuthorization", args: [old.address, to, bring.amount, 0n, bring.validBefore, bring.nonce, v, r, s] }).then(() => "accepted", (e) => /reverted[^:]*:\s*(.+)/.exec(String(e))?.[1] ?? "refused");
  const others = [await front(address), await front(thiefs.account.address)];
  show("MetaMask's signature is no use to anyone but this wallet, by USDC's own word", others.every((x) => x !== "accepted"), others.join(" / "));
  const less = await code(run(wallet, { ...bring, amount: 1_000_000n }));
  show("nor for any other amount", less !== "accepted" && (await usdc(address)) === wasIn, less);
  show("and USDC says that nothing has come in by it yet", !(await wasCollected(client, old.address, bring.nonce)));
  await run(wallet, bring);
  show("brought over from an account with no ETH, to the last digit; neither ever had any", (await usdc(address)) - wasIn === 7_005_678n && (await usdc(old.address)) === 0n && (await client.getBalance({ address: old.address })) + (await client.getBalance({ address })) === 0n, `gas ${gasUsed.at(-1)}`);
  await fork.giveUsdc(old.address, 7_005_678n);
  const twice = await code(run(wallet, bring));
  show("once: the same signature brings in nothing more, and USDC says it was used", twice !== "accepted" && (await usdc(old.address)) === 7_005_678n && (await wasCollected(client, old.address, bring.nonce)), twice);
  const { chain: mainChain, publicRpc, usdc: mainUsdc, usdcName } = networkFor(true);
  const domain = await createPublicClient({ chain: mainChain, transport: http(publicRpc, { retryCount: 5 }) }).readContract({ address: mainUsdc, abi: parseAbi(["function DOMAIN_SEPARATOR() view returns (bytes32)"]), functionName: "DOMAIN_SEPARATOR" });
  show("on Base itself, read only: USDC there takes signatures made with the name we have for it", domain === domainSeparator({ domain: { name: usdcName, version: "2", chainId: mainChain.id, verifyingContract: mainUsdc } }));
  await fork.giveUsdc(address, wasIn);

  // Recovery, twice
  let latest = wallet;
  for (const time of ["first", "second"]) {
    const byWords = await openWithWords(client, words);
    const fresh = softPasskey();
    await run(byWords, { kind: "recover", passkey: fresh.publicKey, removed: toRemove((await readOwners(client, address))!, byWords) });
    const renewed = await withPasskey(address, fresh);
    await assertWhole(client, renewed);
    await run(renewed, pay(1_000_000n));
    const old = await code(run(latest, pay(1_000_000n)));
    show(`lost for the ${time} time: the 12 words alone put a new passkey on, and the lost one stops`, old !== "accepted" && (await readOwners(client, address))!.length === 2, `gas ${gasUsed.at(-3)}; old: ${old}`);
    latest = renewed;
  }
  // Many old keys, passkeys and one of another kind, as a thief could leave behind
  const extra = Array.from({ length: 12 }, () => softPasskey());
  for (const k of extra) await run(latest, { kind: "recover", passkey: k.publicKey, removed: [] });
  const byWords = await openWithWords(client, words);
  const only = softPasskey();
  const had = (await readOwners(client, address))!.length;
  await run(byWords, { kind: "recover", passkey: only.publicKey, removed: toRemove((await readOwners(client, address))!, byWords) });
  const left = (await readOwners(client, address))!;
  const stillIn = await Promise.all([latest.signer as typeof key, ...extra].map(async (k) => (await link({ ...latest, signer: k })) === "accepted"));
  show("fourteen keys on it: the 12 words leave themselves and the new passkey, in one operation", had === 14 && left.length === 2 && !stillIn.includes(true) && left.some((k) => k.owner === only.publicKey), `gas ${gasUsed.at(-1)}`);
  latest = await withPasskey(address, only);
  const other = await code(openWithWords(client, generateMnemonic(english)));
  show("other words open nothing", other === "words_unknown", other);
  const bytes = (await client.getCode({ address }))!;
  const shows = (as: string) => client.request({ method: "anvil_setCode" as never, params: [address, as] as never });
  await shows("0x");
  const unseen = [await code(openWithWords(client, words, address)), await code(openWithWords(client, generateMnemonic(english), address)), await code(assertWhole(client, latest))].join();
  await shows(bytes);
  show("a linked wallet that the network doesn't show for a while: its own words are never called wrong, nor the wallet unfinished", unseen === "wallet_not_shown,words_unknown,wallet_not_shown", unseen);

  // Out with the 12 words and nothing of ours: the script a member would run when no page and no server of BitCorn's is there any more. It asks only the network.
  // Between the two stands a node that answers as others do and as anvil doesn't. `node`: what it says instead, for one question; nothing, and the copy answers.
  type Said = { error: { code: number; message: string } } | { status: number };
  let node: (method: string, params: never) => Promise<Said | undefined> | Said | undefined = () => undefined;
  const between = createServer((q, r) => {
    let body = "";
    q.on("data", (d) => { body += d; });
    q.on("end", async () => {
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: never };
      const said = await node(method, params);
      if (said && "status" in said) { r.writeHead(said.status); r.end(); return; }
      const answer = said ? { jsonrpc: "2.0", id, ...said } : await (await fetch(fork.url, { method: "POST", headers: { "content-type": "application/json" }, body })).json();
      r.writeHead(200, { "content-type": "application/json" });
      r.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((ready) => between.listen(8757, "127.0.0.1", ready));
  /** The words, the address and the last answer. `atYes`: what happens while the last question is on the screen. */
  const wayOut = async (typed: string, to: Address, yes = "YES", atYes?: () => Promise<unknown>) => {
    const it = spawn(process.execPath, [path.resolve(import.meta.dirname, "../way-out/way-out.mjs")], { env: { PATH: process.env.PATH, BASE_RPC: "http://127.0.0.1:8757" } });
    let said = "";
    let asked = false;
    for (const out of [it.stdout, it.stderr]) {
      out.on("data", async (d) => {
        said += d;
        if (asked || !said.includes("Type YES")) return;
        asked = true;
        await atYes?.();
        it.stdin.end(`${yes}\n`);
      });
    }
    it.stdin.write(`${typed}\n${to}\n`);
    await new Promise((done) => it.once("close", done));
    return said;
  };
  const eth = (wei: bigint) => client.request({ method: "anvil_setBalance" as never, params: [starter.address, toHex(wei)] as never });
  const priceOf = async (wei: bigint) => { await client.request({ method: "anvil_setNextBlockBaseFeePerGas" as never, params: [toHex(wei)] as never }); await client.request({ method: "evm_mine" as never }); };
  const asksFor = (said: string) => parseEther(/Send ([\d.]+) ETH/.exec(said)?.[1] ?? "0");
  const [inIt, usual, normal] = [await usdc(address), (await client.getBlock()).baseFeePerGas!, 50_000_000n];
  const list = words.split(" ");
  await priceOf(normal);

  // viem has a node fill in the whole transaction, where it can. One node doesn't have that, and another turns it down for the balance: nothing may hang on it, the sending neither.
  const ways = {
    "without eth_fillTransaction": { code: -32601, message: "the method eth_fillTransaction does not exist/is not available" },
    "whose eth_fillTransaction refuses for the balance": { code: -32000, message: "gas required exceeds allowance (0)" },
  };
  for (const [name, answers] of Object.entries(ways)) {
    node = (method) => (method === "eth_fillTransaction" ? { error: answers } : undefined);
    await eth(0n);
    const none = await wayOut(words, SELLER);
    const asked = asksFor(none);
    await eth(asked / 4n);
    const some = await wayOut(words, SELLER);
    await eth(asked);
    const risen = await wayOut(words, SELLER, "YES", () => priceOf(80n * normal));
    await priceOf(normal);
    const unmoved = (await usdc(address)) === inIt;
    const was = await usdc(SELLER);
    // Exactly what it asked for has arrived, and the price has gone up by a tenth meanwhile.
    const out = await wayOut(words, SELLER, "YES", () => priceOf((normal * 11n) / 10n));
    show(`the way out, on a node ${name}: with no ETH, too little, or a price that rose after the question, it says how much is missing and at which address; with what it asked for, all of it goes out`,
      unmoved && asked > 0n && [none, some, risen].every((x) => x.includes(starter.address) && asksFor(x) > 0n && x.includes("Nothing was sent")) && out.includes("Done.") && inIt > 0n && (await usdc(address)) === 0n && (await usdc(SELLER)) - was === inIt,
      [none, some, risen, out].map((x) => (asksFor(x) ? `asks for ${formatEther(asksFor(x))} ETH` : x.trim().split("\n").at(-1))).join(" / "));
    await fork.giveUsdc(address, inIt);
    await priceOf(normal);
  }
  node = () => undefined;

  await eth(parseEther("0.01"));
  const slip = await wayOut(["bild", ...list.slice(1)].join(" "), SELLER);
  const [strange, unsure, home] = [await wayOut(generateMnemonic(english), SELLER), await wayOut(words, SELLER, "yes"), await wayOut(words, address)];
  const still = (await usdc(address)) === inIt;
  const paper = await wayOut(list.map((x, i) => `${i + 1}. ${x},`).join(" "), SELLER); // as they stand on the paper
  show("without us: the script stops on other words, on anything but YES and on the wallet's own address, names a word that isn't one, and takes the words as they stand on the paper",
    still && slip.includes("word 1, “bild”") && [slip, strange, unsure, home].every((x) => x.includes("Nothing was sent")) && paper.includes("Done.") && (await usdc(address)) === 0n
      && ![strange, unsure, home, paper].some((x) => x.includes(list.slice(0, 3).join(" "))), paper.trim().split("\n").at(-1));
  await fork.giveUsdc(address, inIt);
  // What it says when it stops in the middle: that the network refused only when it did, that nothing was sent only before the sending, and after it that nobody knows.
  const busy = (...methods: string[]) => (method: string) => (methods.includes(method) ? { status: 429 } : undefined);
  const estimate = ["eth_fillTransaction", "eth_estimateGas"];
  const outcast = privateKeyToAccount(generatePrivateKey()).address;
  const listAbi = parseAbi(["function blacklister() view returns (address)", "function blacklist(address account)"]);
  const lister = await client.readContract({ address: USDC, abi: listAbi, functionName: "blacklister" });
  await client.request({ method: "anvil_impersonateAccount" as never, params: [lister] as never });
  await client.request({ method: "anvil_setBalance" as never, params: [lister, toHex(parseEther("1"))] as never });
  await client.waitForTransactionReceipt({ hash: await createWalletClient({ account: lister, chain: NETWORK.chain, transport: http(fork.url) }).writeContract({ address: USDC, abi: listAbi, functionName: "blacklist", args: [outcast] }) });
  await eth(parseEther("0.01"));
  const refused = await wayOut(words, outcast);
  node = busy(...estimate);
  const silent = [await wayOut(words, SELLER)];
  for (const methods of [estimate, ["eth_getBalance"], ["eth_call"]]) {
    node = () => undefined;
    silent.push(await wayOut(words, SELLER, "YES", async () => { node = busy(...methods); }));
  }
  const kept = (await usdc(address)) === inIt;
  node = (method) => (method === "eth_sendRawTransaction" ? { error: { code: -32000, message: "max fee per gas less than block base fee" } } : undefined);
  const unknown = [await wayOut(words, SELLER)];
  node = async (method, params) => { if (method !== "eth_sendRawTransaction") return; await client.request({ method, params } as never); return { status: 503 }; };
  unknown.push(await wayOut(words, SELLER));
  node = () => undefined;
  const [says, never] = [(all: string[], what: string) => all.every((x) => x.includes(what)), (all: string[], what: string) => !all.some((x) => x.includes(what))];
  show("and when it stops in the middle: “wouldn't go through” only when USDC refused it, “nothing was sent” whenever the network is too busy before the sending, and after it neither, whether it was turned down or its answer was lost",
    says([refused], "wouldn't go through") && says([refused, ...silent], "Nothing was sent") && says(silent, "didn't answer") && never([...silent, ...unknown], "wouldn't go through") && kept
      && says(unknown, "isn't known whether it was sent") && never(unknown, "Nothing was sent") && never(unknown, "didn't answer") && (await usdc(address)) === 0n,
    [refused, ...silent, ...unknown].map((x) => x.trim().split("\n").at(-1)).join(" / "));
  await fork.giveUsdc(address, inIt);
  await priceOf(usual);
  between.close();

  // Two passkeys
  const once = privateKeyToAccount(generatePrivateKey());
  const two = walletAddress(once.address);
  const [daily, backup] = [softPasskey(), softPasskey()];
  await run({ address: two, signer: once, ownerIndex: 0, way: "device" }, { kind: "create", starter: once.address, passkey: daily.publicKey, backup: backup.publicKey });
  const keys = (await readOwners(client, two))!;
  show("two passkeys: both on it, and the key it started from is gone", keys.length === 2 && keys.every((k) => [daily, backup].some((x) => x.publicKey === k.owner)), `gas ${gasUsed.at(-1)}`);
  await fork.giveUsdc(two, 5_000_000n);
  const replacement = softPasskey();
  const byBackup = await withPasskey(two, backup, "device");
  await run(byBackup, { kind: "recover", passkey: replacement.publicKey, removed: toRemove(keys, byBackup) });
  await assertWhole(client, await withPasskey(two, replacement, "device"));
  await run(await withPasskey(two, replacement, "device"), pay(1_000_000n));
  show("the second passkey replaces the lost one, and the new one pays", (await usdc(two)) === 4_000_000n);

  // The making of one runs out of gas halfway
  const thrown = privateKeyToAccount(generatePrivateKey());
  const third = walletAddress(thrown.address);
  const making = { starter: thrown.address, passkey: softPasskey().publicKey, backup: softPasskey().publicKey };
  const start: Wallet = { address: third, signer: thrown, ownerIndex: 0, way: "device" };
  starve = true;
  const halfway = await fails(start, { kind: "create", ...making });
  const after = (await readOwners(client, third))!;
  await run(start, { kind: "finish", ...making });
  const whole = (await readOwners(client, third))!;
  show("two passkeys, and making it fails while running: it stays there with only its starting key, and is finished in one step",
    halfway === "reverted" && after.length === 1 && whole.length === 2 && whole.every((k) => [making.passkey, making.backup].includes(k.owner)), `${halfway}, gas ${gasUsed.at(-1)}`);

  // Someone else puts our wallet on the network first: harmless, but it has only one key until we finish.
  const early = privateKeyToAccount(generatePrivateKey());
  const at = walletAddress(early.address);
  const [rich] = (await client.request({ method: "eth_accounts" as never })) as Address[];
  await client.waitForTransactionReceipt({ hash: await createWalletClient({ account: rich, chain: NETWORK.chain, transport: http(fork.url) }).sendTransaction({ to: FACTORY, data: encodeFunctionData({ abi: factoryAbi, functionName: "createAccount", args: [[pad(early.address)], 0n] }) }) });
  const half: Wallet = { address: at, signer: early, ownerIndex: 0, way: "words" };
  const notReady = await code(assertWhole(client, half));
  const late = softPasskey();
  await run(half, { kind: "recover", passkey: late.publicKey, removed: [] });
  await assertWhole(client, await withPasskey(at, late));
  show("a wallet with no way back in can't be used, and setup picks up where it left off", notReady === "recovery_missing", notReady);

  // What became of it, asked of the chain alone
  const send = (amount: bigint): Action => ({ kind: "send", recipient: SELLER, amount });
  const signed = async (amount: bigint) => sign(client, await prepare(client, server, latest, send(amount)));
  const [first, second] = [await signed(1n), await signed(2n)]; // both at the same nonce: only one can ever run
  await submit(server, second.op, second.sent, 20_000);
  const unsent = await signed(3n);
  const states = async () => (await Promise.all([first, second, unsent].map((x) => settle(server, x.sent, 0).then(() => "went", (e) => asFailure(e).code)))).join(" ");
  const now = await states();
  await fork.wait(200);
  const later = await states();
  const tooLate = await code(submit(server, unsent.op, unsent.sent, 0));
  show("asked what became of three: too early to say, confirmed, too early to say; and later: never ran, confirmed, never ran", now === "unsure went unsure" && later === "never_ran went never_ran" && tooLate === "would_fail", `${now}; ${later}; sent late: ${tooLate}`);

  const { op } = await server.prepare({ ...build({ kind: "send", recipient: SELLER, amount: 1n }, latest.address), signature: `0x${"00".repeat(700)}` });
  const most = BigInt(op.callGasLimit) + 3n * BigInt(op.verificationGasLimit) + BigInt(op.preVerificationGas);
  console.log(`     a payment is counted as ${most} gas, ${(most * BigInt(op.maxFeePerGas)) / 10n ** 9n} gwei at today's price, until its real cost is known`);
} catch (err) {
  show("ran to the end", false, err instanceof Error ? `${err.message} ${(err.cause as Error)?.message ?? ""} ${err.stack?.split("\n")[1]}` : err);
  console.log(worker.logs.join("").slice(-1500));
} finally {
  await worker.stop();
  fork.stop();
}
console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
