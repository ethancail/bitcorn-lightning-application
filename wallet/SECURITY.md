# Security of the BitCorn wallet

For the outside reviewer. It says what the window trusts, every way in, what each attacker could do, what stops them and
what doesn't. File names are where to look. Written 2026-12-22, before any review. Nothing here has been audited.

## What there is

- **The window:** one page, one script, one style sheet, at `wallet.bitcornlightning.com`. No other site's code.
- **Its server:** one Cloudflare Worker (`server/`). It serves those files, passes read-only questions to a Base node, and
  decides which operations BitCorn pays Coinbase to put on the network.
- **The wallet:** Coinbase's Smart Wallet contract v1.1 on Base, EntryPoint 0.6. Its repository holds audits by Cantina, Certora and
  Code4rena, all dated from December 2023 to April 2024. We haven't checked that they cover v1.1's exact code.
- **The keys:** a passkey on the member's device, and a recovery: 12 written words, or a passkey on a second device.
  No key is stored by the page or sent anywhere. The browser keeps the wallet's address, the passkey's public key and its id, and
  the references of payments already sent.

The node page (plain HTTP, on the farm's network) can ask. It can't sign, and it isn't believed about anything.

## What the window trusts

| It trusts | For | If that is wrong |
|---|---|---|
| **Its own code, as served** | everything | **All is lost for whoever uses it.** See "Someone who changes our server or its DNS" |
| The device and its browser | keeping the passkey, checking the person, saying which page asked | A device under someone else's control can have a payment approved on it |
| The wallet contract | obeying only its keys | Out of our hands |
| The BitCorn router contract | taking no more than its fee, 1% at most | Its owner is a 2-of-3 Safe |
| A Base node, through our server | balances, the fee, the keys on a wallet | Wrong figures on screen, or a refusal. It can't change what is signed: the amount and address come from the operation itself |
| Coinbase's sponsor | paying, and putting operations on the network | Payments stop. It can't change one |

It does **not** trust the node page, our own server's answers about an operation, or anything in a link.

## Every way in

| Way in | What gets through | Where |
|---|---|---|
| A message from the page that opened the window | Only from a private address, `localhost` or a `.local` name; only that same page from then on; only four exact requests | `conversation.ts`, `origin.ts` |
| A same-tab visit, `#ask=…` | The same four. Who asked is the browser's referrer, never the request. The answer can only go back to that site | `conversation.ts` |
| Someone opening the address directly | The member's own wallet screen. Nothing happens without their passkey | `window.ts` |
| `POST /rpc` | `eth_chainId`, `eth_getCode`, and `eth_call` for eight named reading functions | `server/index.ts` |
| `POST /sponsor/prepare`, `/send`, `/status` | Only what `describe()` recognises to the last byte, for a genuine wallet, inside the limits | `server/relay.ts` |
| The timer | Reads the US sanctions list | `server/sanctions.ts` |

There is no login, no cookie, no admin page, and no route that changes a limit.

## The five things it can sign

Making the wallet, linking it, paying through the router, sending USDC, and replacing a passkey (`policy.ts`). For each operation,
`describe()` reads the bytes, rebuilds the operation from what it understood, and refuses unless the result is identical. The screen is
drawn from what `describe()` returned, after the server's last chance to change anything. The server runs the same function before it pays.

It never signs a call that is good on several networks at once, an approval larger than the payment, a call carrying ETH, a contract
upgrade, or anything that takes the recovery words off a wallet.

## Attackers

### A hostile web page
**Could:** open the window, or send a member to it. **Stopped by:** a public page is never answered and never named; the page can't be
put in a frame; its passkeys work on this exact name only; Approve wakes 0.8 seconds after it appears, so a hurried double tap can't
land on it. **Not stopped:** a look-alike site at another name asking a member to *type their 12 words*. No code can stop that. The
words say "only ever type them on this page".

### A hostile node, or a hostile program on the farm's network
Any device at a private address counts as "a node page".
**Could:** ask for a payment to its own address at any amount; ask for the wallet's address; ask again and again.
**Stopped by:** the member sees the true amount, the true address in full, and which page asked; nothing moves without their passkey;
the address is shared only after a tap; one request at a time; a payment reference is never sent twice from the same browser.
**Not stopped:** a node that swaps the seller's address *before* the member looks. The window shows the swapped address, truthfully. The
member has to compare it with the one the seller gave them. The app has the same limit with MetaMask.

### Someone on the farm's Wi-Fi
**Could:** read and change the node page, because it is plain HTTP. That makes them "a hostile node", above. A link message they alter is
refused. They could link **their own** wallet to the node if the node's API lets them; that is the API's to stop, as today.
**Can't:** read or change the window or anything it sends (HTTPS), or use a passkey.

### Someone who changes our server, its DNS, or this code: the big one
Whoever controls what `wallet.bitcornlightning.com` serves can show one thing and sign another, and can ask for the 12 words. Every
member who opens the window while that lasts is exposed. That means: the Cloudflare account, the domain's registrar, the machine that
publishes, and the packages in the build.

**What reduces it:** its own Worker, apart from every other; no code from anywhere else at run time (`script-src 'self'`, Trusted Types,
the page names the exact hash of its script); one runtime package, `viem`, at an exact version, with every package it brings pinned by hash;
the same source always builds the same files, so what is served can be compared with what was reviewed (`npm run build` prints every hash).
**What doesn't:** none of that helps once the page itself is replaced. A browser has no way to refuse a changed page.
**Before launch, outside this code:** a hardware key on the Cloudflare and registrar accounts, a registrar lock, a CAA record for the
domain, one person allowed to publish, and something outside Cloudflare that fetches the page every few minutes and raises an alarm when a
hash changes.

### A stolen phone
**Unlocked, or its PIN known:** the thief is the member. They can send everything. **Locked:** the passkey asks for the PIN, a face or a
fingerprint each time. The contract itself doesn't insist on that; the window does, twice (it asks for it, and checks the answer says so).
**What the member does:** on another device, use the 12 words or the second passkey. The stolen passkey stops working at once. If the thief
is quicker, the money is gone. There is no freeze, by us or anyone.
**A passkey kept in an Apple or Google account** is as safe as that account.

### Someone who finds the 12 words
They have the wallet, for good. The window can't replace the words. **What the member does:** make a new wallet and send everything to it.

### A stranger who wants to spend BitCorn's money
See `server/limits.ts`. In any 24 hours, whatever they do, the most BitCorn can be made to pay is the three totals added up:
**0.023 ETH, about $34**, plus Coinbase's 7%. Every operation is counted at its worst cost before Coinbase is asked, in one place that
answers one request at a time. From one internet connection the most is a tenth of that. At the price of a real payment today
(half a cent) one connection could in fact spend about 50 cents, because it can only ask 100 times.

They can't: be paid for anything but the five actions, or for a contract that isn't a genuine wallet; name a member's wallet to use up
that member's day (it is counted in nonces, which only the member's key can move); or learn the sponsor's address (never in an answer, and
kept out of the log even when Coinbase repeats it).

**Not stopped: getting in the way.** About ten connections together could use up a pot, and then members can't pay, or join, or recover,
until it frees up over the day. That costs the attacker little. Their money is safe but stuck: they can still use the words with other
software. **The real cure is part 2:** members' nodes hold a signed membership token, so the server can keep a pot for members only.

### A dishonest or broken Base node, or Coinbase
Wrong balance or fee on screen, at worst; the fee can't pass 1% and the total can't change. Coinbase can refuse to carry a payment, for
everyone or for one member. The 12 words work with any other software that knows this wallet contract, so nobody can lock a member out for good.
With two passkeys and no words, the member **does** depend on our address staying up: passkeys work nowhere else.

## Known gaps

1. **The fee.** The router has no "at most this fee". The window reads the fee just before signing, and again after signing and before
   sending, and stops if it moved. What is left is the few seconds between sending and the network running it. The most it could cost the
   seller is the difference up to 1%. What leaves the member's wallet can't change. Only the 2-of-3 Safe can change the fee.
2. **"Did it go?"** If the network doesn't answer, the window says it doesn't know. It never says "not sent" when it might have been.
   Another browser, or the app, doesn't know what this browser sent.
3. **The sanctions check** says "not listed", never "safe". It is in our server, so it only guarantees that BitCorn doesn't pay for the
   transfer. A list older than 7 days stops payments. A wallet being made or recovered doesn't wait for it.
4. **The way to the chain isn't rate-limited** by this code. A stranger can use up our Base node's allowance. A Cloudflare rule should cap it.
5. **Internet addresses** are kept for a day to count new wallets and requests, and cleared at the next request after that.
6. **Words typed on a device that is already compromised** are lost. The second-device recovery doesn't have this problem.
7. **The older passkey standard on some Windows 10 PCs** isn't supported by the contract. The window says to use a phone or a security key.
8. **Not tested:** a real sponsor with these operations, Android, a real security key, a screen reader.

## The mainnet switch

`MAINNET_ON` in `src/config.ts`, off. It is in the code and not a setting, so turning it on is a reviewed change to the published files.
While it is off the window won't start on chain 8453, signs only for 84532, and the server refuses a mainnet sponsor.

## To check it yourself

`npm test` runs the rules and the real server in Cloudflare's own runtime. `checks/` runs it all against the real contracts and in real browsers.
