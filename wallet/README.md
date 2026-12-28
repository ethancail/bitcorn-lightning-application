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
node checks/attacks.ts                               # the independent reviews' attacks, replayed
node checks/firefox.ts                               # the main steps in Firefox
node checks/webkit.ts                                # Safari's engine: opening and talking only (attacks.ts has its reload button)
```

| Path | What |
|---|---|
| `src/policy.ts` | the five things a wallet may do; used by the window **and** the server |
| `src/account.ts` | passkeys, recovery words, signing |
| `src/money.ts` | the figures, and the steps from tap to network |
| `src/conversation.ts`, `src/origin.ts` | which page may ask, and where the answer goes |
| `src/window.ts`, `src/ui.ts` | the screens |
| `server/relay.ts`, `server/ledger.ts` | what BitCorn pays for, and the book of it |
| `server/record.ts` | what the network's own record says became of an operation |
| `client/node-client.ts` | the node page's side, for the app |
| `local/` | a local network copy, a **mock** sponsor and a stand-in node page |

## How a wallet is made

It is Coinbase's open Smart Wallet contract, v1.1. Its address follows from the one key it starts with:

- **12 words:** it starts from the words' key, and the passkey is added in the same step. So the words alone find and open it, always.
- **A second device:** it starts from a key that exists for a moment, and that key is removed in the step that adds the two passkeys.
  Each passkey carries the wallet's address, so either one finds it. The second one has to unlock once before the wallet is made.

BitCorn puts it on the network at once. The page won't use a wallet for money until the chain shows the whole of it: the 12 words and a passkey,
or two passkeys with the starting key gone. The chain can't show whether a device still has its passkey, or ever could use it.
A member whose key is on the wallet can always send their own money out, whole or not. The passkey itself says which kind it belongs to, so a starting key never passes for a way back in.
If making it stops halfway, "Try again" finishes it in one step. If the member left, the page says the wallet was never finished, and a new one can be made.

**Getting back in** puts a new passkey on and takes every other key off, all but the one approving it and the 12 words, in one step. The new one has to
unlock once first. Every passkey is its own entry on a device, so making one never writes over another. This browser remembers which keys a wallet had
when it was last opened here, and tells the member when they have changed.

## The contract with the app (part 2)

**The membership token (rule 9) is required before mainnet.** Without it anyone at all can use up what BitCorn pays for, or the room their neighbours share.
What only the token stops: [SECURITY.md](SECURITY.md), "What only the membership token can stop".

`client/node-client.ts` is the whole of the page's side: `createWalletClient(options)`, then `ask()` straight from a tap and
`resume()` once at page load. Messages are `src/conversation.ts`, version `bitcorn-wallet/1`. Unknown or extra fields are refused.

| Ask | Fields | Answers |
|---|---|---|
| `open` | `address?` (the linked one) | `wallet {address}` |
| `link` | `address`, `message` (from `/api/stablecoin/wallet/challenge`, unchanged) | `linked {message, signature}` |
| `pay` | `address`, `recipient`, `amount`, `tradeRef` | in a window `unsent`, then `sending {userOpHash}`; at the end `sent {txHash, userOpHash}` or `unsure {userOpHash}` |
| `send` | `address`, `recipient`, `amount` | the same as `pay` |

`unsent` means that nothing of this payment has left from this browser so far. The client keeps it to itself: it is how `onSilence` knows whether to say "maybe sent".
Any of them can also answer `cancelled`, `failed {code}` or `busy`. Amounts are whole millionths of a USDC, as text.

The app must:

1. **Keep the wallet's address, and nothing else.** No list of the wallet's keys: the chain has it.
2. **Make a new `tradeRef` for every intended payment, and use the same one when asking again for that payment.** Not a hash of what the member typed: two
   payments with the same words, or none, would share it. An empty one is refused (`no_reference`), and so is one that another payment had, to another address or
   for another amount (`reference_used`): nothing was sent for the new one. The window never sends the same one twice from the same browser, in any tab, unless the first try moved
   nothing: the network's record says so, or Coinbase or our server turned it away before it could run. The app's own duplicate guard still matters: another browser, or a private window,
   doesn't know. Nor does this one once its stored data is gone (Safari may clear it after a week without a visit), or after 2,000 newer payments.
   A `send` has no reference. It is told apart by its request's `id`, which `ask()` makes new each time: the same request again (a page loaded again in Safari) is never sent twice, and a second `ask()` is a second send.
3. **Never show `unsure`, or silence after `pay` or `send`, as "not paid".** Look for a payment on the chain by `tradeRef` first. A `send` has no `tradeRef`: send the member to
   their wallet, which says what became of it. When the app's page is loaded again while the wallet window is open, `resume()` reports silence at once, and the
   window's answer can still follow.
4. **Come back to a plain path** (`back: "/stablecoin"`), and call `resume()` when it loads. In one tab the answer comes back as `#wallet=…`.
   See "In one tab" below.
5. **Check the link signature as today.** `verifySiwe` accepts it unchanged; it reads the chain, so a slow chain is a "try again".
6. **Drop the "you need ETH" check** for a BitCorn wallet, and allow a sender that is a contract.
7. **Be opened by IP address, `localhost` or a `.local` name.** The window refuses any other page, as the API does.
8. **Ask before a linked wallet is replaced** (5b in the backlog, for part 2): when the node already has a wallet linked and another is about to take
   its place, the wallet window asks the member first. The window can't tell today: `open` without an `address` looks like a first link. Part 2 adds that to the request.
9. **Pass on the membership token** (part 2; **required before mainnet**), so BitCorn pays only for members' wallets. The server's place for it is marked in `server/relay.ts`. Not built.
10. **Let its page post a form to the wallet.** If the page ever gets a content security policy with `form-action`, the wallet's address has to be in it.

### In one tab: the usual way on an iPhone

Node page → wallet → node page, with one tap at the start. The node page **posts a form** to the wallet, and the browser writes on it which page posted it (the `Origin` header). The window
goes by that and nothing else. A link can't make a post, and when another site passes a post on, the browser takes the name off, so no other site can ask in the
node page's name. Seen in Chromium, Firefox and Safari's engine, 2026-12-23. Nothing is ever read from the address bar.

- **The node page is gone when the answer goes back:** the browser shows its own "can't connect" page. Reloading it once the node is back brings the answer. The wallet's own screen shows the last thing sent.
- **The member comes back without an answer:** `onSilence`, and the next request opens a window.
- **It needs the browser to say who asked:** a node page served with `Referrer-Policy: no-referrer` can't use one tab.
