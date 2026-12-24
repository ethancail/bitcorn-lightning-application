# Security of the BitCorn wallet

For any careful reader. It says what the window trusts, every way in, what each attacker could do, what stops them and
what doesn't. File names are where to look. Written 2026-12-22; corrected 2026-12-23 after an independent review by an AI agent
found ten faults in the code and ten sentences here that were wrong. No outside firm has audited this, and none is planned.

## What there is

- **The window:** one page, one script, one style sheet, at `wallet.bitcornlightning.com`. No other site's code.
- **Its server:** one Cloudflare Worker (`server/`). It serves those files, passes read-only questions to a Base node, and
  decides which operations BitCorn pays Coinbase to put on the network.
- **The wallet:** Coinbase's Smart Wallet contract v1.1 on Base, EntryPoint 0.6. Its repository holds audits by Cantina, Certora and
  Code4rena, all dated from December 2023 to April 2024. We haven't checked that they cover v1.1's exact code.
- **The keys:** a passkey on the member's device, and a recovery: 12 written words, or a passkey on a second device.
  No key is stored by the page or sent anywhere. The browser keeps the wallet's address, which kind of recovery it has, the
  passkey's public key and its id, and the payments already sent: their references, and what it takes to look them up.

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
| **Our own server** | what became of an operation, and passing the Base node's answers on | It could say a payment went when it didn't, or never ran when it did, and a member could pay twice. The network's record settles it, and anyone can look there |

It does **not** trust the node page or anything in a link. It does **not** take our server's word for **what is being signed**: the
server may add only a price, a sponsor and the next nonce. The window refuses a sponsor address of zeros, which would make the wallet
itself pay, and any operation that could cost more than 0.0004 ETH in all (`checkOperation` in `account.ts`).

## Every way in

| Way in | What gets through | Where |
|---|---|---|
| A message from the page that opened the window | Only from a private address, `localhost` or a `.local` name; only that same page from then on; only four exact requests | `conversation.ts`, `origin.ts` |
| A same-tab visit, `#ask=…` | The same four, once the page the browser names has confirmed it asked. The answer can only go back to that site | `conversation.ts` |
| Someone opening the address directly | The member's own wallet screen. Nothing happens without their passkey | `window.ts` |
| `POST /rpc` | `eth_chainId`, `eth_getCode`, and `eth_call` for eight named reading functions | `server/index.ts` |
| `POST /sponsor/prepare`, `/send` | Only what `describe()` recognises to the last byte, for a genuine wallet, inside the limits | `server/relay.ts` |
| `POST /sponsor/status` | A question about one operation, answered from the network's own record. Counted, 3,000 a day from one connection | `server/relay.ts` |
| Anything over plain HTTP | Nothing but a redirect to HTTPS | `server/index.ts` |
| The timer | Reads the US sanctions list | `server/sanctions.ts` |

There is no login, no cookie, no admin page, and no route that changes a limit.

## The five things it can sign

Making the wallet (or finishing one whose making stopped halfway), linking it, paying through the router, sending USDC, and replacing
passkeys (`policy.ts`). For each operation, `describe()` reads the bytes, rebuilds the operation from what it understood, and refuses
unless the result is identical. The server runs the same function before it pays.

**A payment or a send** is drawn on screen from what `describe()` returned, after the server's last chance to change anything. **Making
and recovering** use fixed sentences instead. What they say *afterwards* (how many passkeys were turned off, what opens the wallet now)
is read from the chain, never from what was asked for.

It never signs a call that is good on several networks at once, an approval larger than the payment, a call carrying ETH, a contract
upgrade, or anything that takes the recovery words off a wallet that has them. Finishing a second-device wallet does take a key off: the
one it started from, which nobody holds.

## Attackers

### A hostile web page
**Could:** open the window, or send a member to it. **Stopped by:**
- A public page that opens the window is never answered and never named.
- **In one tab, the browser's word for who asked isn't enough.** A browser keeps naming the private page a member left, even when a public
  site passed them on. So the window first goes back to the page named, with a one-time code, and shows nothing until that page returns
  the code with a request of its own. A page that didn't ask has nothing to return (`checkAsker`).
- The page can't be put in a frame.
- Approve wakes 0.8 seconds after it appears, so a hurried double tap can't land on it.

**Its passkeys work on `wallet.bitcornlightning.com` and on every name under it.** That is the browsers' rule, and no code here can change it.
**So no subdomain of `wallet.bitcornlightning.com` may ever be created**, for anything: a page at `x.wallet.bitcornlightning.com` could ask
for a member's passkey and get a signature over whatever it liked.

**Not stopped:** a look-alike site at another name asking a member to *type their 12 words*. No code can stop that. The words say
"only ever type them on this page".

### A hostile node, or a hostile program on the farm's network
Any device at a private address counts as "a node page".
**Could:** ask for a payment to its own address at any amount; ask for the wallet's address; ask again and again.
**Stopped by:** the member sees the true amount, the true address in full, and which page asked; nothing moves without their passkey;
the address is shared only after a tap; one request at a time; a payment reference is sent once from one browser, however many tabs
ask and in whatever case it is written, unless the network's record shows that it moved nothing and can't any more.
**Not stopped:** a node that swaps the seller's address *before* the member looks. The window shows the swapped address, truthfully. The
member has to compare it with the one the seller gave them. The app has the same limit with MetaMask.

### Someone on the farm's Wi-Fi
**Could:** read and change the node page, because it is plain HTTP. That makes them "a hostile node", above. A link message they alter is
refused. They could link **their own** wallet to the node if the node's API lets them; that is the API's to stop, as today.
**Can't:** read or change the window or anything it sends, once it is open over HTTPS, or use a passkey.
**Not fully stopped: the very first visit.** Our server answers plain HTTP only with a redirect to HTTPS, and a browser that has been here
once refuses plain HTTP for two years (HSTS). But someone who controls the farm's Wi-Fi and alters the node page can send a *first-time*
visitor to `http://wallet.bitcornlightning.com` and answer in our server's place. They can't use a passkey there; they can ask for the 12
words under the real name. What closes it is the browsers' built-in list. Our header is ready for that list, but it takes only whole
domains: `bitcornlightning.com` itself has to send the same header, every name under it has to work over HTTPS, and Ethan has to submit
it at hstspreload.org.

### Someone who changes our server, its DNS, or this code: the big one
Whoever controls what `wallet.bitcornlightning.com` serves can show one thing and sign another, and can ask for the 12 words. Every
member who opens the window while that lasts is exposed. That means: the Cloudflare account, the domain's registrar, the machine that
publishes, and the packages in the build.

**What reduces it:** its own Worker, apart from every other; no code from anywhere else at run time (`script-src 'self'`, Trusted Types,
the page names the exact hash of its script); one runtime package, `viem`, at an exact version, with every package it brings pinned by hash;
the same source always builds the same files, so what is served can be compared with what was reviewed (`npm run build` prints every hash).
**What doesn't:** none of that helps once the page itself is replaced. A browser has no way to refuse a changed page.
**Before launch, outside this code:** no name under `wallet.bitcornlightning.com`, ever (a wildcard DNS record counts as one); a hardware key on the Cloudflare and registrar accounts, a registrar lock, a CAA record for the
domain, one person allowed to publish, and something outside Cloudflare that fetches the page every few minutes and raises an alarm when a
hash changes.

### A stolen phone
**Unlocked, or its PIN known:** the thief is the member. They can send everything. **Locked:** the passkey asks for the PIN, a face or a
fingerprint each time. The contract itself doesn't insist on that; the window does, twice (it asks for it, and checks the answer says so).
**What the member does:** on another device, use the 12 words or another passkey. That puts a new passkey on and, in the same operation,
takes off **every** key but the new one, the one approving it and the 12 words, whichever was lost and however many there were. The window
says how many went only after reading the chain again, and if a key was added at the same moment it says so and offers to start over. If the
thief is quicker, the money is gone. There is no freeze, by us or anyone.
**A thief who had the phone for a minute** could have added a passkey of their own, and it stays until a recovery. The member's own screen says
what opens the wallet ("1 passkey and your 12 words"), so an extra one can be seen.
**A passkey kept in an Apple or Google account** is as safe as that account.

### Someone who finds the 12 words
They have the wallet, for good. The window can't replace the words. **What the member does:** make a new wallet and send everything to it.

### A stranger who wants to spend BitCorn's money
See `server/limits.ts`. In any 24 hours, whatever they do, the most BitCorn can be made to pay is the three totals added up:
**0.023 ETH, about $34**, plus Coinbase's 7%. Every operation takes a place at its worst cost before Coinbase is asked to pay for it, in one
book that answers one request at a time. Every call to Coinbase is counted before it is made, the estimates and the sends included; what
became of an operation is read from the Base node, so asking about it costs Coinbase nothing.

| From | Calls to Coinbase in a day | Of each pot at one time |
|---|---|---|
| One connection: an IPv4 address or an IPv6 /56 | 400, about 100 payments | a tenth |
| The IPv6 /48 around it | 1,200 | a fifth |
| The IPv6 /32 around that | 4,000 | half |

At the price of a real payment (half a cent on 2026-12-22) one connection could spend about 50 cents.

They can't: be paid for anything but the five actions, or for a contract that isn't a genuine wallet; name a member's wallet to use up
that member's day (it is counted in nonces, which only the member's key can move); or learn the sponsor's address (never in an answer, and
kept out of the log even when Coinbase repeats it).

**A place nobody uses comes back.** Coinbase's yes lasts two minutes. A minute after it ends, the server may give the place back, once the chain
shows that the operation didn't run (`takePlace`). It does that when a pot is full or a share is used up, so asking without paying no longer
closes a pot for a day. Two kinds of place stay for the whole day, to keep the ceiling true: one whose yes has no end we can read, and one where
Coinbase never answered.

**Not stopped: getting in the way.** Someone with connections in about ten unrelated networks can still fill a pot, by asking again as the places
come back, until those connections run out of calls. At the prices of 2026-12-22 that is under an hour for ten of them, and a whole day takes
hundreds. While it lasts members can't pay, or join, or recover. Their money is safe but stuck: they can still use the 12 words with other
software. The limits are also shared by everyone in one block: a phone company can put many members in one /48 or /32.
**The cure is part 2:** members' nodes hold a signed membership token. The server will check it before anything is counted, so the pots are for
members only. Its place is marked in `prepare` in `server/relay.ts`; nothing is built for it yet.

### A dishonest or broken Base node, or Coinbase
Wrong balance or fee on screen, at worst; the fee can't pass 1% and the total can't change. Coinbase can refuse to carry a payment, for
everyone or for one member. The 12 words work with any other software that knows this wallet contract, so nobody can lock a member out for good.
With two passkeys and no words, the member **does** depend on our address staying up: passkeys work nowhere else.

## Known gaps

1. **The fee.** The router has no "at most this fee". The window reads the fee just before signing, and again after signing and before
   sending, and stops if it moved. What is left is the few seconds between sending and the network running it. The most it could cost the
   seller is the difference up to 1%. What leaves the member's wallet can't change. Only the 2-of-3 Safe can change the fee.
2. **"Did it go?"** The window says "nothing was sent" only when it is known: the payment was turned away before it could run, for a reason that is
   about the payment itself, or the network's own record shows that it didn't run and can't any more. Any other answer, or none, and the window
   looks in that record for up to 160 seconds. If the record still doesn't settle it, the window says it doesn't know, and keeps the payment's
   reference so it isn't sent again. That record comes through our server (see "What the window trusts"). Asked again later, however much later, it
   answers from the record: confirmed, never ran, or not known yet. **Another browser, or the app, doesn't know what this browser sent.**
3. **The sanctions check** says "not listed", never "safe". It is in our server, so it only guarantees that BitCorn doesn't pay for the
   transfer. A list older than 7 days stops payments. A wallet being made or recovered doesn't wait for it.
4. **Plain reads of the chain (`/rpc`) aren't rate-limited** by this code. A stranger can use up our Base node's allowance. A Cloudflare rule should cap it.
5. **Internet addresses** are kept for about a day to count new wallets and calls, and cleared at the next request after that.
6. **Words typed on a device that is already compromised** are lost. The second-device recovery doesn't have this problem.
7. **The older passkey standard on some Windows 10 PCs** isn't supported by the contract. The window says to use a phone or a security key.
8. **Very many keys.** One recovery can take off about 80 keys, by the size our server accepts (tried with 13). A thief who first added more than that could make our server refuse it. The 12 words
   still work with other software.
9. **A recovery takes the good ones off too.** Nobody can tell which passkey was lost, so a member with passkeys on three devices sets the others up again.
10. **Not tested:** a real sponsor with these operations, a real iPhone or Android phone, a real security key, a screen reader.

## The mainnet switch

`MAINNET_ON` in `src/config.ts`, off. It is in the code and not a setting, so turning it on is a reviewed change to the published files.
While it is off the window won't start on chain 8453, signs only for 84532, and the server refuses a mainnet sponsor.

## To check it yourself

`npm test` runs the rules and the real server in Cloudflare's own runtime. `checks/` runs it all against the real contracts and in real browsers.
`checks/attacks.ts` replays the review's attacks.
