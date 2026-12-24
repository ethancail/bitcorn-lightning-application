# The BitCorn wallet

The window at `wallet.bitcornlightning.com` where a member makes a wallet, links it, pays, sends their money out and gets
back in, and the small server behind it. Test network only until Ethan turns on `MAINNET_ON` in `src/config.ts`.

**What it trusts and what could go wrong: [SECURITY.md](SECURITY.md).** Every sentence a member reads: `src/words.ts`.
What BitCorn pays for in a day: `server/limits.ts`.

```bash
npm ci --ignore-scripts                 # here, and in ../app/api (the app's own link check is used from there)
npm run typecheck && npm test           # rules, money, and the real server in Cloudflare's runtime
node local/serve.ts                     # try it by hand: a local copy of the test network, pretend money
npm run build                           # dist/, with the hash of every file
```

These need Foundry or a browser. Run them through `node ../scripts/harness-slot.mjs heavy run -- …`:

```bash
node checks/chain.ts                                 # the real contracts, through the real server
node checks/chromium.ts [browser] [host] [quick]     # the whole window in Chromium, Chrome or Brave
node checks/attacks.ts                               # the independent review's attacks, replayed
node checks/firefox.ts                               # the main steps in Firefox
node checks/webkit.ts                                # Safari's engine: opening and talking only
```

| Path | What |
|---|---|
| `src/policy.ts` | the five things a wallet may do; used by the window **and** the server |
| `src/account.ts` | passkeys, recovery words, signing |
| `src/money.ts` | the figures, and the steps from tap to network |
| `src/conversation.ts`, `src/origin.ts` | which page may ask, and where the answer goes |
| `src/window.ts`, `src/ui.ts` | the screens |
| `server/relay.ts`, `server/ledger.ts` | what BitCorn pays for, and the book of it |
| `client/node-client.ts` | the node page's side, for the app |
| `local/` | a local network copy, a **mock** sponsor and a stand-in node page |

## How a wallet is made

It is Coinbase's open Smart Wallet contract, v1.1. Its address follows from the one key it starts with:

- **12 words:** it starts from the words' key, and the passkey is added in the same step. So the words alone find and open it, always.
- **A second device:** it starts from a key that exists for a moment, and that key is removed in the step that adds the two passkeys.
  Each passkey carries the wallet's address, so either one finds it.

BitCorn puts it on the network at once. The page won't use a wallet for money until the chain shows the whole of it: the 12 words and a passkey,
or two passkeys with the starting key gone. The passkey itself says which kind it belongs to, so a starting key never passes for a way back in.
If making it stops halfway, "Try again" finishes it in one step. If the member left, the page says the wallet was never finished, and a new one can be made.

**Getting back in** puts a new passkey on and takes every other key off, all but the one approving it and the 12 words, in one step.

## The contract with the app (part 2)

`client/node-client.ts` is the whole of the page's side: `createWalletClient(options)`, then `ask()` straight from a tap and
`resume()` once at page load. Messages are `src/conversation.ts`, version `bitcorn-wallet/1`. Unknown or extra fields are refused.

| Ask | Fields | Answers |
|---|---|---|
| `open` | `address?` (the linked one) | `wallet {address}` |
| `link` | `address`, `message` (from `/api/stablecoin/wallet/challenge`, unchanged) | `linked {message, signature}` |
| `pay` | `address`, `recipient`, `amount`, `tradeRef` | `sending {userOpHash}`, then `sent {txHash, userOpHash}` or `unsure {userOpHash}` |
| `send` | `address`, `recipient`, `amount` | the same as `pay` |

Any of them can also answer `cancelled`, `failed {code}` or `busy`. Amounts are whole millionths of a USDC, as text.

The app must:

1. **Keep the wallet's address, and nothing else.** No list of the wallet's keys: the chain has it.
2. **Use one `tradeRef` per intended payment, and the same one when asking again.** The window never sends the same one twice from the
   same browser, in any tab, in capitals or not, unless the network's record shows the first try moved nothing and can't any more. The app's
   own duplicate guard still matters: another browser doesn't know.
3. **Never show `unsure`, or silence after `pay` or `send`, as "not paid".** Look for the payment on the chain by `tradeRef` first.
4. **Come back to a plain path** (`back: "/stablecoin"`), and call `resume()` **first thing** when it loads, before anything slow. In one tab the page
   is opened twice: once so the wallet can check that it really asked (`resume()` answers that by itself and goes straight back), and once with
   the answer, as `#wallet=…`. See "In one tab" below.
5. **Check the link signature as today.** `verifySiwe` accepts it unchanged; it reads the chain, so a slow chain is a "try again".
6. **Drop the "you need ETH" check** for a BitCorn wallet, and allow a sender that is a contract.
7. **Be opened by IP address, `localhost` or a `.local` name.** The window refuses any other page, as the API does.
8. **Ask before a linked wallet is replaced** (5b in the backlog, for part 2): when the node already has a wallet linked and another is about to take
   its place, the wallet window asks the member first. The window can't tell today: `open` without an `address` looks like a first link. Part 2 adds that to the request.
9. **Pass on the membership token** (part 2), so BitCorn pays only for members' wallets. The server's place for it is marked in `server/relay.ts`. Not built.

### In one tab: the usual way on an iPhone

Node page → wallet → node page → wallet → node page, with one tap at the start. The first visit to the wallet shows only "Checking with your BitCorn page".
It sends a one-time code to the page the browser says asked. `resume()` there returns it with the request from that page's own memory, and only then does
the wallet show who asked and what for.

- **The node page is slow:** the member keeps seeing "Checking with your BitCorn page". After 10 seconds it says the page hasn't answered and that nothing was sent,
  with "Try again" and "Open my wallet here instead". If the page answers after all, the tab carries on by itself, unless the member chose to open the wallet.
- **The node page is gone:** the browser shows its own "can't connect" page. Reloading it once the node is back carries on where it was. Back leads to the node
  page as it was left, which reports `onSilence`.
- **The page doesn't confirm** (it was a different page, or an app without `resume()`): that page simply opens. The wallet never says it asked.
- **It needs the browser to say who asked,** as before: a node page served with `Referrer-Policy: no-referrer` can't use one tab.
