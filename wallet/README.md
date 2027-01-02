# The BitCorn wallet

The window at `wallet.bitcornlightning.com` where a member makes a wallet, links it, pays, sends their money out and gets
back in, and the small server behind it. Test network only until Ethan turns on `MAINNET_ON` in `src/config.ts`.
**What must be true before that is one list:** SECURITY.md, "The mainnet switch". First on it is `RPC_URL`, a secret of the server's: a Base node that answers searches. The public one there refuses them, and then no payment is ever confirmed.

**What it trusts and what could go wrong: [SECURITY.md](SECURITY.md).** Every sentence a member reads: `src/words.ts`.
What BitCorn pays for in a day, and how many dollars members may pay through it: `server/limits.ts`.

```bash
npm ci --ignore-scripts                 # here, and in ../app/api (the app's own link check is used from there); for checks/app.ts and off.ts also in ../app/web and ../app/web/runtime
npm run typecheck && npm test           # rules, money, and the real server in Cloudflare's runtime
node local/serve.ts                     # try it by hand: a local copy of this build's network, pretend money
npm run build                           # dist/, with the hash of every file
```

These need Foundry or a browser. Run them through `node ../scripts/harness-slot.mjs heavy run -- …`:

```bash
node checks/chain.ts                                 # the real contracts, through the real server
node checks/chromium.ts [browser] [host] [quick]     # the whole window in Chromium, Chrome or Brave
node checks/attacks.ts                               # the independent reviews' attacks on the window, replayed
node checks/firefox.ts                               # the main steps in Firefox, and Firefox dying right after a payment left
node checks/webkit.ts                                # Safari's engine: opening and talking only (attacks.ts has its reload button)
node checks/app.ts                                   # the app itself, web and API, with this wallet: a computer's window, a phone's one tab, Back and Forward, and Chrome dying right after a payment left
node checks/off.ts <commit>                          # with the setting unset, the app side by side with an earlier one
```

Run one of these at a time in one folder: each builds `dist/` anew.

**They follow the switch.** `local/fork.ts` copies the network that this build is for, so with `MAINNET_ON` true they run on a local copy of Base itself, with made-up money: the live network is only read, with no key and no account. To see the switched-on build, copy the repository somewhere else, set the switch to true in that copy, and run them there. Never set it here for that.
`checks/off.ts` and `checks/app.ts` build the app for the same network.

**The book's tables have changed since the first commits, and nothing changes old ones over,** because nothing has shipped. A test deployment from before 2027-01-01 must have its storage deleted, or its requests fail: delete that test Worker, with its Durable Objects, and publish it again.

| Path | What |
|---|---|
| `src/policy.ts` | the six things a wallet may do; used by the window **and** the server |
| `src/account.ts` | passkeys, recovery words, signing |
| `src/money.ts` | the figures, the steps from tap to network, and what this browser remembers of what left |
| `src/disk.ts` | the same record on the disk before anything leaves, for a browser that dies the moment after |
| `src/conversation.ts`, `src/origin.ts` | which page may ask, and where the answer goes |
| `src/metamask.ts` | asking MetaMask, on this page, for the one signature that brings its USDC over |
| `src/names.ts` | what a saved name may be made of, and when two are the same to the eye |
| `src/window.ts`, `src/ui.ts` | the screens |
| `server/relay.ts`, `server/ledger.ts` | what BitCorn pays for and the dollars it passes on, and the book of both |
| `server/membership.ts` | whether a membership token is one BitCorn pays for |
| `server/record.ts` | what the network's own record says became of an operation, and what it takes to say that one never ran |
| `client/node-client.ts` | the node page's side. The app has a copy of it, and of `src/conversation.ts`, `src/origin.ts` and `src/names.ts`, in `app/web/src/bitcorn-wallet/`: its image is built from `app/web` alone. The API has one of `src/names.ts`. A test there fails when they differ. **This is the source** |
| `way-out/` | getting the money out with the 12 words when none of BitCorn's pages is there any more: the steps, and a script that uses nothing of ours |
| `local/` | a local network copy, a **mock** sponsor, a stand-in node page, and the real app for `checks/app.ts` |

## How a wallet is made

It is Coinbase's open Smart Wallet contract, v1.1. Its address follows from the one key it starts with: the key that the 12 words make. The passkey is added in the same step. So the words alone find and open it, always.

BitCorn puts it on the network at once. The page won't use a wallet for money until the chain shows the whole of it: the 12 words and a passkey. The chain can't show whether a device still has its passkey, or ever could use it.
A member whose key is on the wallet can always send their own money out, whole or not. The passkey itself says which kind it belongs to, so a starting key never passes for a way back in.
If making it stops halfway, "Try again" finishes it in one step. If the member left, the page says the wallet was never finished, and a new one can be made.

**A second device is an extra,** put on later from the wallet's own page with "Set up one more device": another phone, a tablet or a security key. It has to unlock once first, then the device the member already had approves it, and nothing comes off. It needs no ticket: BitCorn pays as for getting back in, and counts it as that.

**Until 2027-01-01 a wallet could be made with a second device and no words:** it started from a key that existed for a moment, and that key was removed in the step that added the two passkeys. None is made any more. One that was made so still opens, pays and can be got back into, and is whole only with two passkeys and the starting key gone (`isWhole`).

**The 12 words are checked** when the wallet is made: all of them, or two of them for whoever puts the rest off. They can't be copied from the screen, nor pasted into that check: it is a check of the paper. Where a member gets back in, pasting is fine, and typing them there counts as having checked them. The wallet's own page has "Check my 12 words", which says right or wrong and changes nothing. A wallet with words that is there already, and about which this browser hasn't asked yet, is asked about once before it is linked; the member is sent to that page for it and can go on.

**Two wallets in one browser:** the wallet's own page opens the last one used there, and "Open another wallet" opens any other the device has.

**Getting back in** puts a new passkey on and takes every other key off, all but the one approving it and the 12 words, in one step. The new one has to
unlock once first. Every passkey is its own entry on a device, so making one never writes over another. This browser remembers which keys a wallet had
when it was last opened here, and tells the member when they have changed.

## The contract with the app

The app's side is `app/web/src/stablecoin/useBitcornWallet.ts` and `walletTrips.ts`, and `app/api/src/stablecoin/bitcornWallet.ts`.
**It is off on every node** until `BITCORN_WALLET_URL` is set to this page's address (`docs/API.md`), always off on the treasury, and off while a node doesn't know its own ID yet and so can't tell whether it is the treasury.

`client/node-client.ts` is the whole of the page's side: `createWalletClient(options)`, then `ask()` straight from a tap and
`resume()` once at page load. It resumes by itself when the browser brings the page back from memory. Messages are `src/conversation.ts`, version `bitcorn-wallet/1`. Unknown or extra fields are refused.

| Ask | Fields | Answers |
|---|---|---|
| `open` | `address?` (the linked one), `ticket?` or `noTicket?` | `wallet {address}`. With an `address` only after this device has unlocked it by itself, so the page may say that it opens there. When another device or a security key did, the window says so, offers to set this one up, and answers `cancelled` if the member leaves it at that |
| `link` | `address`, `message` (from `/api/stablecoin/wallet/challenge`, unchanged), `linked?` (the wallet this one would replace) | `linked {message, signature}` |
| `pay` | `address`, `recipient`, `amount`, `tradeRef`, `nth?` (the how-manieth request for this very payment), `name?` (what the node calls the recipient), `alike?` (one like it that the node has, `{amount, at, read}`), `ticket?` or `noTicket?` | in a window `unsent`, then `sending {userOpHash}`; at the end `sent {txHash, userOpHash}` or `unsure {userOpHash?, noMemory?}` |
| `send` | `address`, `recipient`, `amount`, `nth?`, `name?`, `ticket?` or `noTicket?` | the same as `pay`. The same `id` again is the same money: it says what became of it |
| `collect` | `address`, `nth?`, `ticket?` or `noTicket?` | the same as `pay`, or `arrived {userOpHash}`: it is in the wallet by USDC's own word, and the transaction isn't known yet. The member brings their own USDC over from MetaMask; how much, and from which account, the page is never told |

`name` is made of plain letters, numbers and a few signs, 40 at most (`src/names.ts`); anything else and the whole request is refused. The window shows it as the node's word, always with the full address, and compares it
with what this browser itself remembers. **Give the one the member tapped, with its address, and never look it up again later:** the names can change on the node meanwhile. Leave it out when the member gave none: never make one up. What it can and can't catch: [SECURITY.md](SECURITY.md), "A saved name".

`unsent` means that nothing of this payment had left from this browser when the window took it up. The client keeps it to itself: it is how `onSilence` knows whether to say "maybe sent". It isn't taken back when another window sends the
same payment later, so it only speaks for its own request.
`cancelled` and `failed` hold for every request up to `upTo`, by its `nth`: none of them sends the payment after that, one whose window is still loading included (`takeBack` in `src/money.ts`). A later request still can. Without `nth` they hold only for the requests whose window had
already taken the payment up.
Both carry `all` when this browser knows what became of every one of those requests, from the first on: it has a note of each, and none can have sent the payment without a record of it on the disk (`knowsAll` in `src/money.ts`). Then the page needn't wait for the node's list, if the no covers the newest request it knows of.
Both carry `noMemory` when the page had asked for this before and this browser doesn't know what came of that (`nth` above 1, and its stored data cleared, or that window never loaded), or when that data was cleared while this window was open. Then they speak for this one request, and an earlier one may have gone.
Every answer and every silence comes with the id of the request it is about.
**The window itself warns of the same money to the same address,** for three days, on its approve screen (`doubled` in `src/money.ts`). It needs nothing from the page for that, and the page can't turn it off.
**It remembers only its own browser. So the page may add `alike`:** a payment like this one from the same wallet, made in the member's other browser, by the node's list. `read` is true when the node has read it from the network, false when it was only told. The window shows it as the node's word ("Your node says that you already paid …"), only where it remembers none itself, and changes nothing else: not the button, not what is signed. Only figures get through, no text of the page's. The app sends it for three days too (`paidBefore` in `twoWallets.ts`).
**`went`: what the window has just told the member of earlier ones.** When it says that an earlier payment or send from this wallet went, the page gets `[{ref, txHash?}]`, the newest 20: a payment by its `tradeRef`, a send or a collect by its request's `id`. In a window it comes at once, as an answer of the type `went` that ends nothing; in one tab with the answer that does. Without it the page went on saying that it couldn't tell. It says nothing about the request it came with.
`unsure` carries `noMemory`, and no hash, when this very request was open here before and this browser doesn't know what came of it: Safari posted it again after its data was cleared. Then it may have gone, and asking again tells nobody more.
Any of them can also answer `cancelled {upTo?, all?, noMemory?}`, `failed {code, upTo?, all?, noMemory?}` or `busy`. Amounts are whole millionths of a USDC, as text.

**The ticket.** BitCorn pays for members. The member's node trades its membership token for a ticket, server to server: `POST /ticket`,
`Authorization: Bearer <token>`, body `{"wallet": "0x…" | null}`, answer `{ticket, until}`. The page passes only the ticket on, through the client's `ticket`
option, which is asked right after the tap while the window opens. It is good for an hour, 10 tries, and that one wallet. With `null` it is for making one new wallet and finishing that same one, and for getting back into a wallet already known as
that member's. A wallet that a ticket was to make is known once the network's record shows that our operation made it. Without a ticket the server pays for two things, on a wallet that a member's ticket once paid for: getting back in, and sending out.
**The limits in dollars.** A `pay` can be $1,000 at most, a member's payments $2,500 in 24 hours, and everybody's together $10,000 (`LIMITS.dollars`). The server holds to them, and the window says so before there is anything to approve; the page gets `failed` with `over_payment_cap`, `over_member_day` or `over_daily_cap`.
`send` and `collect` don't count and have no such limit. What that leaves open: [SECURITY.md](SECURITY.md), "The limits in dollars".
`noTicket` says why there is none when that isn't about the membership: `unchecked`, nobody could be asked or something is wrong on BitCorn's side; or `other_wallet`, it isn't the linked one any more. It only picks the words.

### A member's 20 wallets

BitCorn remembers at most 20 wallets as one member's, for good (`LIMITS.perMember.wallets`), and pays for no new one after that. The operator can see them and take one off, from a computer of their own. `OPERATOR_KEY` is a secret of this server's (`wrangler.toml`); without it there is no such way in, and no page can use it.

```bash
read -rs KEY   # paste it: it stays out of the shell's history
curl -sS https://wallet.bitcornlightning.com/operator/wallets -H "Authorization: Bearer $KEY" -d '{"member":"02…"}'                  # the list
curl -sS https://wallet.bitcornlightning.com/operator/wallets -H "Authorization: Bearer $KEY" -d '{"member":"02…","off":"0x…"}'      # without this one; "took" says whether it was there
```

It moves no money, and the wallet stays its owner's. **What it does change:** for a wallet taken off, BitCorn pays nothing without a ticket any more. So its owner gets back in, or sends out, only with a ticket of a member's node, or with the 12 words and other software. **Take off only one that the
member says isn't theirs, or one that is empty and isn't the one linked to their node.** The list doesn't show which one that is, so ask the member: their page shows it under Manage. An empty wallet can be the one they use every day. One made in the last 24 hours keeps its place until they are over.

The app must:

1. **Keep the wallet's address, which kind of wallet it is and on which network, and nothing else.** No list of the wallet's keys: the chain has it. One linked on another network counts as not linked: the same address may be out of reach for good there.
2. **Make a new `tradeRef` for every intended payment, and use the same one when asking again for that payment.** Not a hash of what the member typed: two
   payments with the same words, or none, would share it. An empty one is refused (`no_reference`), and so is one that another payment had, to another address or
   for another amount (`reference_used`): nothing was sent for the new one. The window never sends the same one twice from the same browser, in any tab, unless the first try moved
   nothing: the network's record says so, or Coinbase or our server turned it away before it could run. **Another browser, or a private window, doesn't know,** so the app
   lets only the browser that asked for a payment ask for it again. Nor does this one know once its stored data is gone (Safari may clear it after a week without a visit), or after 2,000 newer payments.
   A `send` or a `collect` has no reference. It is told apart by its request's `id`: `ask()` makes a new one each time, unless the page gives it one. The same `id` again (a page loaded again in Safari, or a page that asks what became of it) is never sent twice; a new one is a second send.
3. **Never show `unsure`, or silence after `pay` or `send`, as "not paid".** A payment that went is in the node's list of payments, by its `tradeRef`, a minute or two later. That it isn't there means something only once the list is whole (`complete_to` in `docs/API.md`), for this network and the router it was asked for through, up to a block made after it can last have left:
   its ticket is good for an hour, and the page takes 85 minutes from the last request. Number the requests for one payment (`nth`), in all tabs together, and never start over. Silence after `unsent` ends that one request at once, because the wallet says `sending` before a payment leaves, and the page hears that before it sees the window closed. So does silence before the wallet was given it (`onSilence`, `given`), and a page that wasn't left (`onNotLeft`);
   a no ends all up to its `upTo`. Say "not sent" only while every request ever made is over, and take it back when another is made: another tab's window may send it. A no from one request must not close a later request for the same payment, and asking again about one that may have gone must
   not say that nothing has left. **An answer is about its own request: a no to a later one never settles an earlier one,
   however alike they are, and is never said as "your money is still there".** A `send` or a `collect` has no `tradeRef`: keep each one that isn't settled, by its `id`, and ask again with that same `id`, counted by `nth`: the wallet
   then says what became of it, or, with `noMemory`, that it can't: then say so, and never send the member back to ask again. Silence isn't an answer either: whoever went back before approving looks the same as whoever's answer was lost, so ask the member, in words that are right for both. When the app's page is loaded again while the wallet window is open, `resume()` reports silence at once, always as money that may have gone, and the
   window's answer can still follow.
4. **Come back to a plain path** (`back: "/stablecoin"`), and call `resume()` when it loads. In one tab the answer comes back as `#wallet=…`.
   See "In one tab" below.
5. **Check the link signature as today.** `verifySiwe` accepts it unchanged; it reads the chain, so a slow chain is a "try again".
6. **Have no "you need ETH" check** for a BitCorn wallet, and allow a sender that is a contract.
7. **Be opened by IP address, `localhost` or a `.local` name.** The window refuses any other page, as the API does.
8. **Say which wallet is linked now** (`linked`) when asking to link another. The window then asks the member before that one is replaced, with both addresses in full. Without it a page
   could have a wallet replaced unasked, and the window can't tell: it goes by what the page says. The window can stay open for a while, so the node has to check, when the link arrives, that the wallet the member was asked about is still the linked one.
9. **Get a ticket for each request that BitCorn pays for,** from its own node, and keep the membership token off the page.
10. **Let its page post a form to the wallet.** If the page ever gets a content security policy with `form-action`, the wallet's address has to be in it.

### Turned off while there is money in the wallet

Turning `BITCORN_WALLET_URL` off on a node hides this wallet from the node's page. It doesn't touch the money: that is on the network, and only the member's own keys move it. The node's page then offers MetaMask only, and tells a member whose last linked wallet is a BitCorn wallet to go to the wallet's own page. While that note is there, the page offers no Send, Add USDC, Get paid or first steps: nobody should put money where they have just been told to take it out. The balance and the list stay. **Tell members before it is turned off all the same:** that note is gone once another wallet is linked, and it can't tell of a wallet that was replaced before.

**To move it out,** on the device and in the browser where the member uses the wallet:

1. Open `https://wallet.bitcornlightning.com` itself, typed in and not through the node. Tap "Open my wallet", with the face, finger or PIN as ever.
2. It shows the money. Tap "Move money out", paste the address (for Coinbase its USDC address **on Base**), then "All of it".
3. Check the address, and approve. However much it is: the limits in dollars are for payments. No fee: BitCorn still covers the network's, also without a membership (`withoutTicket` in `server/limits.ts`: 10 a day for a member, and 2 for each wallet whatever the others used).

- **If it shows another wallet of theirs:** "Open another wallet", at the bottom of that page.
- **On another device,** or when that one is lost: the same page, "I lost my phone", and the 12 words or another device that was set up.
- **What doesn't work any more:** paying through BitCorn, making a new wallet, and bringing money in from MetaMask. Those need a ticket from the node.
- **What still comes in** to the wallet's address is the member's, and shows on that page. So whoever pays them should get the new address.
- **A payment that was in doubt** is no longer on the node's page. The wallet's own page looks it up when it is opened in the browser that sent it.
- **If this page is gone too:** the 12 words still get the money out, with a little ETH and the script in [way-out/](way-out/README.md). Typed into MetaMask they show $0, because the wallet has an address of its own. A wallet with a second device and no words, from before 2027-01-01, has nothing else (SECURITY.md, "Known gaps"). **So this page has to stay up for as long as any member has money in such a wallet,** whatever the switch says.

Turned on again, everything is where it was: the link, the payments and their notes.

### Where the app keeps them

| Rule | Where | Shown by |
|---|---|---|
| 1 | `member_base_wallet.wallet_address`, `kind` and `chain_id` (migration 093), nothing else; `listActiveBaseWallets` | `bitcornWallet.http.test.ts`; `checks/app.ts` |
| 2 | `moves.ts` for a send and a collect; `tradeRef.ts` `newTradeRef`; one per payment in `MoneyForm.tsx`; MetaMask's in `unclearTries.ts`; the same one from "Try again" and "Check in my wallet"; the node refuses one used for another payment (`writeDown`) | `tradeRef.test.ts`; `bitcornWallet.http.test.ts`; `checks/app.ts` (the same note twice) |
| 3 | `tradeRef.ts` (`lookInList`: when the node's list would have a payment); `moves.ts` (money moved out or brought in that nobody has settled); `askedHere.ts` (the count, and the one check behind "nothing was sent"); `walletTrips.ts` `unclear`, `notSent`, `stillTrue`; the node's list of payments that may have left (`stablecoin_payment`), whichever wallet they were asked of, with the last request's id | `walletTrips.test.ts`; `broughtBack.test.ts`; `offline.test.ts`; `tradeRef.test.ts`; `bitcornWallet.http.test.ts`; `checks/app.ts` (the same move started again after a lost answer, in another tab and at the node's other address too, a wallet that never got the request, an answer that never comes, a second browser, two tabs with a window each, one of them still loading, Back after paying, and that no page ever searches the network) |
| 4 | `useBitcornWallet.ts` | `checks/app.ts` (the phone) |
| 5 | `POST /api/stablecoin/wallet`, unchanged | `checks/chain.ts`, `checks/app.ts` |
| 6 | `useBitcornSettle.ts`, `checkForBitcornWallet` in `settleFlow.ts` | `checks/app.ts` (a wallet with no ETH pays) |
| 7 | nothing to do: the API refuses other pages already | `index.publicName.test.ts` |
| 8 | `walletTrips.ts` `link` and `linked`; the node's `linkedSince` | `walletTrips.test.ts`; `bitcornWallet.http.test.ts`; `checks/app.ts` (a replaced wallet, one linked meanwhile) |
| 9 | `bitcornWallet.ts` `getTicket`, and only for the linked wallet | `bitcornWallet.http.test.ts`; `bitcornWallet.ticketWhy.http.test.ts`; `test/server.test.ts`; `checks/app.ts` (a lapsed member) |
| 10 | the app's page has no such policy today | |

### In one tab: the usual way on an iPhone

Node page → wallet → node page, with one tap at the start. The node page **posts a form** to the wallet, and the browser writes on it which page posted it (the `Origin` header). The window
goes by that and nothing else. A link can't make a post, and when another site passes a post on, the browser takes the name off, so no other site can ask in the
node page's name. Seen in Chromium, Firefox and Safari's engine, 2026-12-23. Nothing is ever read from the address bar.

- **The node page is gone when the answer goes back:** the browser shows its own "can't connect" page. Reloading it once the node is back brings the answer. The wallet's own screen shows the last thing sent.
- **No internet at the tap:** the node page hands over `reachable` and `onNotLeft`. When nobody could be asked for a ticket (`unchecked`) **and** the page can't read the network either (one read, 8 seconds at most), the page isn't left and `onNotLeft` is
  told: the wallet never got this one request and never will. It counts as a window closed before it was given anything, never as the wallet's own no: an earlier request for the same money may have gone. With only one of the two failing it goes to the wallet as
  ever. A phone that has internet for those two and not for the wallet's page still ends at the browser's error page, and then with `onSilence`.
- **The member comes back without an answer:** `onSilence`, and the next request opens a window.
- **The member goes back after the answer has come:** the browser may show the page from before the trip as it was left. The app's image sends no `Cache-Control` (`serve`, seen 2026-12-24), so it may be kept. The answer went to the page loaded after it, so this one gets `onSilence`, once, whether or not its note is
  still in `sessionStorage`. The app then goes by what that later page wrote down in this browser, and by the node's list.
- **It needs the browser to say who asked:** a node page served with `Referrer-Policy: no-referrer` can't use one tab.
