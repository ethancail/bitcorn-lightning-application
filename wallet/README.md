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

BitCorn puts it on the network at once. The page won't use a wallet that isn't there with a way back in.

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
   same browser. The app's own duplicate guard still matters: another browser doesn't know.
3. **Never show `unsure`, or silence after `pay` or `send`, as "not paid".** Look for the payment on the chain by `tradeRef` first.
4. **Come back to a plain path** (`back: "/stablecoin"`). The answer arrives as `#wallet=…` on it; `resume()` reads and clears it.
5. **Check the link signature as today.** `verifySiwe` accepts it unchanged; it reads the chain, so a slow chain is a "try again".
6. **Drop the "you need ETH" check** for a BitCorn wallet, and allow a sender that is a contract.
7. **Be opened by IP address, `localhost` or a `.local` name.** The window refuses any other page, as the API does.
