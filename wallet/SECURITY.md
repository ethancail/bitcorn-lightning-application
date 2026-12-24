# Security of the BitCorn wallet

For any careful reader. It says what the window trusts, every way in, what each attacker could do, what stops them and
what doesn't. File names are where to look. Written 2026-12-22; corrected three times by 2026-12-24, after independent reviews by AI agents.
They found ten faults in the code, then twenty-three, then three, and each time sentences here that were wrong. No outside firm has audited this, and none is planned.

## What there is

- **The window:** one page, one script, one style sheet, at `wallet.bitcornlightning.com`. No other site's code.
- **Its server:** one Cloudflare Worker (`server/`). It serves those files, passes read-only questions to a Base node, and
  decides which operations BitCorn pays Coinbase to put on the network.
- **The wallet:** Coinbase's Smart Wallet contract v1.1 on Base, EntryPoint 0.6. Its repository holds audits by Cantina, Certora and
  Code4rena, all dated from December 2023 to April 2024. We haven't checked that they cover v1.1's exact code.
- **The keys:** a passkey on the member's device, and a recovery: 12 written words, or a passkey on a second device.
  No key is stored by the page or sent anywhere. The browser keeps the wallet's address, which kind of recovery it has, the
  passkey's public key and its id, the public keys each wallet had when it was last opened, and what was sent: to whom, how much, its reference, and what it takes to look it up.

The node page (plain HTTP, on the farm's network) can ask. It can't sign, and it isn't believed about anything.

## What the window trusts

| It trusts | For | If that is wrong |
|---|---|---|
| **Its own code, as served** | everything | **All is lost for whoever uses it.** See "Someone who changes our server or its DNS" |
| The device and its browser | keeping the passkey, checking the person, saying which page asked | A device under someone else's control can have a payment approved on it |
| The wallet contract | obeying only its keys | Out of our hands |
| The BitCorn router contract | taking no more than its fee, 1% at most | Its owner is a 2-of-3 Safe |
| A Base node, through our server | balances, the fee, the keys on a wallet | Wrong figures on screen, a wallet said not to be finished or its keys to have changed, or a refusal. It can't change what is signed: the amount and address come from the operation itself |
| Coinbase's sponsor | paying, and putting operations on the network | Payments stop. It can't change one |
| **Our own server** | what became of an operation, and passing the Base node's answers on | It could say a payment went when it didn't, or never ran when it did, and a member could pay twice. The network's record settles it, and anyone can look there |

It does **not** trust the node page or anything in a link. It does **not** take our server's word for **what is being signed**: the
server may add only a price, a sponsor and the next nonce. It takes those by name, keeps its own bytes for the rest, drops anything else the server
says, and signs for its own network whatever the answer names. The window refuses a sponsor address of zeros, which would make the wallet
itself pay, and any operation that could cost more than 0.0004 ETH in all (`fillIn` and `sign` in `account.ts`).

## Every way in

| Way in | What gets through | Where |
|---|---|---|
| A message from the page that opened the window | Only from a private address, `localhost` or a `.local` name; only that same page from then on; only four exact requests | `conversation.ts`, `origin.ts` |
| A form posted to `/`, in the same tab | The same four, from the private page the browser itself names as the one that posted it. The answer can only go back to that site. The server copies what was posted into the page as letters and digits | `conversation.ts`, `server/index.ts` |
| Someone opening the address directly | The member's own wallet screen. Nothing happens without their passkey, and nothing is read from the address bar | `window.ts` |
| `POST /rpc` | `eth_chainId`, `eth_getCode`, and `eth_call` for eight named reading functions | `server/index.ts` |
| `POST /sponsor/prepare`, `/send` | Only what `describe()` recognises to the last byte, for a wallet that is genuine both when we agree and just before it is passed on, inside the limits | `server/relay.ts` |
| `POST /sponsor/status` | A question about one operation, answered from the network's own record. At most 4 calls to the Base node each, and 1,000 an hour from one connection | `server/record.ts` |
| Anything over plain HTTP | Nothing but a redirect to HTTPS | `server/index.ts` |
| Two timers | One reads the US sanctions list. The other gives back places nobody used | `server/sanctions.ts`, `server/ledger.ts` |

There is no login, no cookie, no admin page, and no route that changes a limit.

## The five things it can sign

Making the wallet (or finishing one whose making stopped halfway), linking it, paying through the router, sending USDC, and replacing
passkeys (`policy.ts`). For each operation, `describe()` reads the bytes, rebuilds the operation from what it understood, and refuses
unless the result is identical. The server runs the same function before it pays.

**A payment or a send** is drawn on screen from what `describe()` returned, after the server's last chance to change anything. **Making
and recovering** use fixed sentences instead. What they say *afterwards* is said only once the chain shows it. What opens the wallet now is read
from the chain. How many passkeys were turned off is the number the operation that ran took off, and it is said only when the chain shows that none of them is left.

It never signs a call that is good on several networks at once, an approval larger than the payment, a call carrying ETH, or a contract
upgrade. **No screen of it takes the recovery words off a wallet.** Finishing a second-device wallet does take a key off: the one it started from, which nobody holds. The bytes
of that look the same for a wallet with words, so the server pays for it only where no other key was ever added.

## Attackers

### A hostile web page
**Could:** open the window, or send a member to it. **Stopped by:**
- A public page that opens the window is never answered and never named.
- **In one tab, only a posted form counts.** After a link, a browser keeps naming the private page a member left, even when a public
  site passed them on. On a post it names the page that made it, and takes the name off when another site passes it on (`fromTab`).
- The page can't be put in a frame.
- Approve wakes 0.8 seconds after it appears, so a hurried double tap can't land on it. The time runs even while another window covers this one, so a page that
  uncovers it later could still catch a tap. The passkey still has to be used.

**Its passkeys work on `wallet.bitcornlightning.com` and on every name under it.** That is the browsers' rule, and no code here can change it.
**So no subdomain of `wallet.bitcornlightning.com` may ever be created**, for anything: a page at `x.wallet.bitcornlightning.com` could ask
for a member's passkey and get a signature over whatever it liked.

**Not stopped:** a look-alike site at another name asking a member to *type their 12 words*. No code can stop that. The words say
"only ever type them on this page".

### A hostile node, or a hostile program on the farm's network
Any device at a private address counts as "a node page".
**Could:** ask for a payment to its own address at any amount; ask for the wallet's address; ask again and again.
**Stopped by:** the member sees the true amount, the true address in full, and which page asked, greeting or not; nothing moves without their passkey;
a wallet's address is shared only after a tap, though a page that already knows it is told without one that this browser has it; one request at a time; a payment reference is sent once from one browser, however many tabs
ask and in whatever case it is written, unless the first try moved nothing: the network's record says so, or it was turned away before it could run (README, rule 2, has the limits of this);
the same reference for another address or amount is refused, and never called sent.
**Not stopped:** a node that swaps the seller's address *before* the member looks. The window shows the swapped address, truthfully. The
member has to compare it with the one the seller gave them. The app has the same limit with MetaMask.

### Someone on the farm's Wi-Fi
**Could:** read and change the node page, because it is plain HTTP. That makes them "a hostile node", above. A link message altered in its words, page, wallet or network is
refused. **One with their own node's ID in place of the member's is not:** the window shows the ID, and only the member can see it is wrong. The attacker's node could then show the member's
wallet as linked to it. No money moves by that. They could also link **their own** wallet to the node if the node's API lets them; that is the API's to stop, as today.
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
**What the member does, and the page says it in this order:**
1. **Take the lost phone out of the Apple or Google account.** A passkey kept in such an account copies itself to every device still in it, a new one too, and is only as safe as that account.
2. On another device, use the 12 words or another passkey. That puts a new passkey on and, in the same operation, takes off **every** key but the
   new one, the one approving it and the 12 words. Before anything is made, the page says how many that is and that a second device is among them. **If the keys change while the member is doing this,** it says so and shows the new
   figures before they approve; with the 12 words it asks for a tap that it otherwise doesn't need. A key that comes on after that, while the operation is on its way, is found by reading the
   chain again: the page says so and offers to start over. How many it says were turned off is the number that operation took off.
3. **If someone else may have used the wallet, make a new one and send everything to it.** A recovery can't undo all a thief can do.

If the thief is quicker, the money is gone. There is no freeze, by us or anyone.

**What a thief who had the phone for a minute can leave behind,** with this page or software of their own: a passkey of their own; the member's backup or 12 words taken off; a permission for
someone to take USDC later; the wallet pointed at another contract. A recovery takes off the first. **It can't undo the others.** A USDC permission lives in the USDC contract and
outlasts every key. Finding one means searching the network's whole history, which our Base node allows 200 blocks at a time, so the page doesn't look, and says so. For a wallet pointed at another contract our server
refuses to pay, so a recovery here fails.
**How the member can notice:** each browser remembers which keys a wallet had when it was last opened there, and says so when they have changed, even if there are as many as before. It can't
notice for a browser that never opened the wallet, or when the thief used that same browser and answered the question.

### Someone who finds the 12 words
They have the wallet, for good. The window can't replace the words. **What the member does:** make a new wallet and send everything to it.

### A stranger who wants to spend BitCorn's money
See `server/limits.ts`. In any 24 hours, whatever they do, the most BitCorn can be made to pay is the three totals added up:
**0.023 ETH, about $34**, plus Coinbase's 7%. Every operation takes a place at its worst cost before Coinbase is asked to pay for it, in one
book that answers one request at a time. Every call to Coinbase is counted before it is made, the estimates and the sends included; what
became of an operation is read from the Base node, so asking about it costs Coinbase nothing.

| From | Calls to Coinbase in an hour, before a yes | For recoveries, apart | Of each pot at one time |
|---|---|---|---|
| One connection: an IPv4 address or an IPv6 /56 | 300, 100 payments | 60 | a tenth |
| The /24 or IPv6 /48 around it | 900 | 180 | a fifth |
| The /16 or IPv6 /32 around that | 3,000 | 600 | half |

A yes adds at most 3 sends, counted for that operation and not for the connection. What is really spent stays counted for the day, so one connection can spend a tenth of the pots, about $3.40 a day.

They can't: be paid for anything but the five actions; name a member's wallet to use up
that member's day (it is counted in nonces, which only the member's key can move); or learn the sponsor's address (never in an answer, and
kept out of the log even when Coinbase repeats it). A contract that isn't a genuine wallet gets nothing: we look when we agree, and again just before we pass the operation on. An owner who
points a wallet at another contract after that, or hands the operation to another bundler, can still have BitCorn pay for something else, up to the gas already agreed. The ceiling is the real limit.

**A place nobody uses comes back by itself.** Coinbase's yes lasts two minutes. A minute after it ends the server looks, on a timer, at what ran at that wallet's nonce (`alarm` in
`server/ledger.ts`). If it wasn't ours, the place is free, whoever asks next or doesn't. It goes by place and not by request, the longest waiting first, so neither one wallet asked about
a thousand times nor a full pot holds up another. Two kinds of place stay for the whole day, to keep the ceiling true: one whose yes has no end we can read, and one where
Coinbase never answered.

**Calls outside, at worst:** 9 to prepare an operation (6 to the Base node, 3 to Coinbase), 3 to send one, 4 to say what became of one, 1 for a plain read, and 37 each time the timer runs (12 places, 3 each, and 1). Cloudflare's
free plan allows 50.

### What only the membership token can stop
Part 2 gives members' nodes a signed membership token, and the server will check it before anything is counted. **It is required before mainnet.** Its place is marked in `prepare` in `server/relay.ts`; nothing is
built. Until then nobody proves who they are, so all of this stays open:

1. **Filling a pot by asking, over and over.** By our own arithmetic, at the prices of 2026-12-22 (about 100 places in each small pot, and 3 minutes until one comes back), keeping it full takes about 20
   connections in 3 unrelated networks for new wallets, 100 in 10 for recoveries, and 80 in 8 for payments. It costs them nothing. While it lasts members can't join, recover or pay through BitCorn, and a few minutes after it stops they can.
2. **A stranger behind the same address using up what neighbours share,** on purpose and in seconds: a phone company or a satellite service puts many members behind one address. The calls come back on the hour, and they can use them up again.
   A place in a pot comes back about 3 minutes after it was taken, and they can take it again each time. **So it lasts for as long as they keep asking,** and is over within the hour after they stop, or a day after for a place whose operation really ran (that takes wallets of their own). What still works meanwhile:
   sending something already agreed, and everything from an unrelated connection. While only the calls are gone, and not the share in 3, a wallet made here also has three tries an hour of its own at a recovery, unless they name that very wallet.
3. **A neighbour holding the connection's share of the recovery pot.** One address may hold a tenth of it. A stranger behind that address can fill the tenth by asking for recoveries of about nine wallets
   BitCorn already knows: they only name them, and sign nothing. Then **nobody behind that address can get back into a wallet through BitCorn,** a wallet's own three tries included, until the stranger stops and a place comes back, minutes
   later. From an unrelated connection it works at once, and the 12 words work with other software. We keep the limit as it is: if wallets BitCorn knows could pass it, one connection that names enough of them could fill the whole pot, for everybody.
4. **Spending BitCorn's money on wallets that aren't members',** up to the ceiling above, each day.
5. **Using up the calls** Coinbase and the Base node allow us.

Members' money stays safe through all of it, and the 12 words, while they are still on the wallet, work with other software.

### A dishonest or broken Base node, or Coinbase
A wrong balance or a wrong fee on screen: the router can't take more than 1%, but the window doesn't check the figure it was told. A wallet said not to be finished, or its keys to have changed. It never says on such an answer that a
wallet holds no money or that a passkey can be deleted. The total that leaves can't change. Coinbase can refuse to carry a payment, for
everyone or for one member. The 12 words work with any other software that knows this wallet contract, so nobody can lock a member out for good while the words are on the wallet. Any one passkey can take them off.
With two passkeys and no words, the member **does** depend on our address staying up: passkeys work nowhere else.

## Known gaps

1. **The fee.** The router has no "at most this fee". The window reads the fee just before signing, and again after signing and before
   sending, and stops if it moved. What is left is the few seconds between sending and the network running it. The most it could cost the
   seller is the difference up to 1%. What leaves the member's wallet can't change. Only the 2-of-3 Safe can change the fee.
2. **"Did it go?"** The window says "nothing was sent" only when it is known: the payment was turned away before it could run, for a reason that is
   about the payment itself, or the network's own record shows that it didn't run and can't any more. Any other answer, or none, and the window
   looks in that record for up to 160 seconds. If the record still doesn't settle it, the window says it doesn't know. **Every payment and send is written down in this browser right before it goes.** The next time the
   window is opened, for whatever reason, it looks up those nobody has settled and shows them before anything else. One that isn't settled is never forgotten to make room.
   **Loading the page again never asks again for something that already left.** Safari's reload button sends the node page's request a second time. The record says which request it was for, so the page shows what became of it instead, also after
   the network confirmed it or turned it down. A new request from the node for the same send is a new send: only a payment has a reference that tells the two apart. That record comes through our server (see "What the window trusts").
   **Another browser, a private window, or the app doesn't know what this browser sent,** and neither does this one if its stored data is cleared: Safari may do that after a week without a visit.
3. **The sanctions check** says "not listed", never "safe". It is in our server, so it only guarantees that BitCorn doesn't pay for the
   transfer. A list older than 7 days stops payments. A wallet being made or recovered doesn't wait for it.
4. **Plain reads of the chain (`/rpc`) aren't rate-limited** by this code, and 1,000 questions to `/sponsor/status` are up to 4,000 reads. A stranger can use up our Base node's allowance. A Cloudflare rule should cap both.
5. **Internet addresses** are kept for about an hour to count calls and new wallets, and for up to a day with a place in the pots. They are cleared at the next request after that.
6. **Words typed on a device that is already compromised** are lost. The second-device recovery doesn't have this problem.
7. **The older passkey standard on some Windows 10 PCs** isn't supported by the contract. The window says to use a phone or a security key.
8. **Very many keys.** One recovery can take off about 80 keys by the size our server accepts, but when a passkey approves it, the gas limit comes first, at about 45 to 50 (the review's measurement; we tried 13). A thief who first added more
   could make our server refuse it. The 12 words, if they are still on the wallet, work with other software. A second-device wallet has nothing else.
9. **A recovery takes the good ones off too.** Nobody can tell which passkey was lost, so a member with passkeys on three devices sets the others up again.
10. **A passkey that is gone still counts.** The chain shows which keys may open a wallet, not whether a device still has them. "2 passkeys" can be one, if the other was deleted from its device.
11. **Not tested:** a real sponsor with these operations, a real iPhone or Android phone, a real security key, a passkey copying itself between real devices, Cloudflare's real timers, a screen reader.

## The mainnet switch

`MAINNET_ON` in `src/config.ts`, off. It is in the code and not a setting, so turning it on is a reviewed change to the published files.
While it is off the window opens no wallet on chain 8453, signs only for 84532 even if our server's answer names another network, and the server refuses a mainnet sponsor.

## To check it yourself

`npm test` runs the rules and the real server in Cloudflare's own runtime. `checks/` runs it all against the real contracts and in real browsers.
`checks/attacks.ts` replays all three reviews' attacks.
