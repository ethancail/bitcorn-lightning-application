# Security of the BitCorn wallet

For any careful reader. It says what the window trusts, every way in, what each attacker could do, what stops them and
what doesn't. File names are where to look. Written 2026-12-22; corrected eleven times by 2026-12-26, after independent reviews by AI agents.
They found ten faults in the code, then twenty-three, then three, in the wallet's place in the app, with the membership ticket, nineteen, and in the fixes for those twelve; in the simpler wallet eight more, two of them about money, and in the fixes for those twelve, one about money, and in the fixes for those three, one about money, and in the fix for that one and what came with it, eight, one of them about money, and in the fixes for those eight, three, one of them about money, and then four small ones; and each time sentences here that were wrong.
**What was changed after the eleventh review, no reviewer has read yet,** the node's hint of a payment like this one and the news of earlier ones (both 2026-12-28) included, nor what was changed on 2026-12-29 after a twelfth looked at the window and a thirteenth at what was changed for that. The limits in dollars (2027-01-01) one reviewer has read; what was changed after that, nobody yet. No outside firm has audited this, and none is planned.

## What there is

- **The window:** one page, one script, one style sheet, at `wallet.bitcornlightning.com`. No other site's code.
- **Its server:** one Cloudflare Worker (`server/`). It serves those files, passes read-only questions to a Base node, and
  decides which operations BitCorn pays Coinbase to put on the network.
- **The wallet:** Coinbase's Smart Wallet contract v1.1 on Base, EntryPoint 0.6. Its repository holds audits by Cantina, Certora and
  Code4rena, all dated from December 2023 to April 2024. We haven't checked that they cover v1.1's exact code.
- **The keys:** a passkey on the member's device, and 12 written words as the way back in. Whoever wants one can put a second device on top, later, from the wallet's own page.
  Until 2027-01-01 a member could choose a second device in place of the words. Ethan decided that day that everybody gets the words. No wallet is made without them any more; one that was still opens and works.
  No key is stored by the page or sent anywhere. The browser keeps the wallet's address, which kind of recovery it has, whether its 12 words were checked here (`right` or `later`, never a word), the
  passkey's public key and its id, the public keys each wallet had when it was last opened, and what was sent: to whom, by what name, how much, its reference, and what it takes to look it up.

The node page (plain HTTP, on the farm's network) can ask. It can't sign, and it isn't believed about what is signed. It is believed about two things that only change what the window says: which wallet is linked now, and why
there is no ticket. It also says what it calls the person being paid. That is shown as its word, and compared.

## What the window trusts

| It trusts | For | If that is wrong |
|---|---|---|
| **Its own code, as served** | everything | **All is lost for whoever uses it.** See "Someone who changes our server or its DNS" |
| The device and its browser | keeping the passkey, checking the person, saying which page asked | A device under someone else's control can have a payment approved on it |
| The wallet contract | obeying only its keys | Out of our hands |
| The BitCorn router contract | taking no more than its fee, 1% at most | Its owner is a 2-of-3 Safe |
| A Base node, through our server | balances, the fee, the keys on a wallet, and what became of an operation | Wrong figures on screen, a wallet said not to be finished or its keys to have changed, or a refusal. It can't change what is signed: the amount and address come from the operation itself. One that leaves a payment out, is behind, is on another network or refuses makes the window say that it doesn't know. One that lies on purpose, and gives a false number for the wallet, can make it say that a payment never ran when it did |
| Coinbase's sponsor | paying, and putting operations on the network | Payments stop. It can't change one |
| **Our own server** | what became of an operation, and passing the Base node's answers on | It could say a payment went when it didn't, or never ran when it did, and a member could pay twice. The network's record settles it, and anyone can look there |

It does **not** trust the node page about a payment, or anything in a link. It does **not** take our server's word for **what is being signed**: the
server may add only a price, a sponsor and the next nonce. It takes those by name, keeps its own bytes for the rest, drops anything else the server
says, and signs for its own network whatever the answer names. The window refuses a sponsor address of zeros, which would make the wallet
itself pay, and any operation that could cost more than 0.0004 ETH in all (`fillIn` and `sign` in `account.ts`).

## Every way in

| Way in | What gets through | Where |
|---|---|---|
| A message from the page that opened the window | Only from a private address, `localhost` or a `.local` name; only that same page from then on; only five exact requests | `conversation.ts`, `origin.ts` |
| A form posted to `/`, in the same tab | The same five, from the private page the browser itself names as the one that posted it. The answer can only go back to that site. The server copies what was posted into the page as letters and digits | `conversation.ts`, `server/index.ts` |
| Someone opening the address directly | The member's own wallet screen. Nothing happens without their passkey, and nothing is read from the address bar | `window.ts` |
| `POST /rpc` | `eth_chainId`, `eth_getCode`, the newest block (for its time), and `eth_call` for nine named reading functions. One call to the Base node each, and 5,000 an hour from one connection | `server/index.ts` |
| `POST /sponsor/prepare`, `/send` | Only what `describe()` recognises to the last byte, for a wallet that is genuine both when we agree and just before it is passed on, inside the limits on what it costs BitCorn and on the dollars it pays | `server/relay.ts` |
| `POST /sponsor/status` | A question about one operation, answered from the network's own record. At most 3 calls to the Base node each, and 1,000 an hour from one connection | `server/record.ts` |
| Anything over plain HTTP | Nothing but a redirect to HTTPS | `server/index.ts` |
| `POST /ticket` | A member's node, with a membership token the treasury signed, that hasn't ended and has full scope. A browser is refused: it puts a page's name on every post. The answer is a ticket | `server/index.ts`, `server/membership.ts` |
| Two timers | One reads the US sanctions list. The other gives back places nobody used | `server/sanctions.ts`, `server/ledger.ts` |
| `POST /operator/wallets` | Only with `OPERATOR_KEY`, a secret of at least 32 characters, and never from a page. It lists one member's wallets and can take one off that list. Unset, the answer is 404. **Whoever steals it** can see which wallets are whose, and take BitCorn's payment without a ticket away from any of them: then a member who has lost their node gets back in only with the 12 words and other software. It moves no money, and changes no limit and no wallet | `server/index.ts`, `server/ledger.ts` |

There is no login, no cookie, no admin page, and no route that changes a limit.

## The six things it can sign

Making the wallet (or finishing one whose making stopped halfway), linking it, paying through the router, sending USDC, collecting USDC that the member's MetaMask signed over to it, and replacing
passkeys (`policy.ts`). Putting one more device on is that last one with nothing taken off. For each operation, `describe()` reads the bytes, rebuilds the operation from what it understood, and refuses
unless the result is identical. The server runs the same function before it pays.

**A payment or a send** is drawn on screen from what `describe()` returned, after the server's last chance to change anything. **Making
and recovering** use fixed sentences instead. What they say *afterwards* is said only once the chain shows it. What opens the wallet now is read
from the chain. How many passkeys were turned off is the number the operation that ran took off, and it is said only when the chain shows that none of them is left.

It never signs a call that is good on several networks at once, an approval larger than the payment, a call carrying ETH, or a contract
upgrade. **No screen of it takes the recovery words off a wallet,** and `describe()` refuses a new passkey that comes with that. Finishing a second-device wallet does take a key off: the one it started from, which nobody holds. This page doesn't
ask for that any more; our server still pays for it, for a window that was loaded before. The bytes of it look the same for a wallet with words, so the server pays only where no other key was ever added.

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

### A window swapped for another
**The page that opened this window can put another page in it, at any moment** (the review of 2026-12-29). So whoever alters the node's page on the farm's Wi-Fi can let the real window open, wait until the member has seen the right
address, and then swap it for a look-alike that asks for the 12 words. The address bar does change, and nothing else has to. Browsers allow this to every page that opens a window, and the talk between the two pages needs that link, so the code can't close it.
**What it takes:** the member types the words. Then everything is lost. A passkey is of no use to the look-alike: it works at this address only.
**What we do is tell the member,** where the words are first seen, and again where they are typed in a window that a node opened: it is safer to close that one, and to open this page oneself. The node's page says it under Manage too, but whoever alters that page can take it out there.
**And this window never asks for the words of a wallet that is there already,** unless the member taps "I lost my phone": "Check my 12 words" is only on the wallet's own page, and before an older wallet is linked the member is sent there. All 12 are typed in a window from the node only once,
when the wallet is made and that same window has just shown them.

### A hostile node, or a hostile program on the farm's network
Any device at a private address counts as "a node page".
**Could:** ask for a payment to its own address at any amount; ask for the wallet's address; ask again and again.
**Stopped by:** the member sees the true amount, the true address in full, and which page asked, greeting or not; nothing moves without their passkey;
a wallet's address is shared only after a tap, though a page that already knows it is told without one that this browser has it; one request at a time; a payment reference is sent once from one browser, however many tabs
ask and in whatever case it is written, unless the first try moved nothing: the network's record says so, or it was turned away before it could run (README, rule 2, has the limits of this);
the same reference for another address or amount is refused, and never called sent.
**It can also say that you paid this before** (`alike` in `conversation.ts`), or leave that out. That is worth one more warning on the approve screen, in our words and marked as the node's: an amount and a time get through, and no text. It can't take away what this browser remembers itself, and doesn't change the button or what is signed. A made-up one can put a member off a payment, which such a node can do anyway.
**It hears which earlier payments went** when the window has just told the member so (`went`): their references and transactions, only of the wallet it asked about, and the network shows those to anyone.
**Not stopped:** a node that swaps the seller's address *before* the member looks. The window shows the swapped address, truthfully. The
member has to compare it with the one the seller gave them. The app has the same limit with MetaMask. Once this browser has paid that seller, "A saved name", below, helps.

### A saved name that leads somewhere else
A member can give an address a name and pick it next time. The names are kept on the node, whose API has no login, so **any device on the farm's network can point "Dave's Elevator" at an address of its own.** The node and its page can't
know. The window goes by what it remembers by itself, on its own HTTPS site, where nothing on that network can write: with every payment and send that leaves, the name it was approved under is written down beside the address (`recall` in `money.ts`).

| What the window finds | What the member sees |
|---|---|
| This name's last payment went to another address | A screen of its own **before** anything can be approved: "“Dave's Elevator” has a different address now", both in full, and "Stop, don't send" first |
| The same address as last time | "Same address as last time" |
| It paid this address before, under another name | Both names, and "Check that it's the right one" |
| It paid this address before, and never under a name | "but not under this name", as a warning and not as a tick: the tick would seem to vouch for the name |
| It doesn't know the address | "This browser doesn't remember paying this address. Call them and have them read it to you" |

The address is on the approve screen every time, in full. Capitals, accents, spaces, signs and letters that look alike (1, l and I; 0 and O; rn and m; cl and d) don't make another name, and a name in any other alphabet is refused, and so is one with something in it that reads as an address (`0x90F7…`, or `Ox90F7…` with a letter O: "ox" and then three or more characters of an address or that look like one, a number among them, also with signs or a space between; "Ox5 Ranch" is a name): it could be the right address, over the wrong one. The window puts the name in quotation marks, so that a name like "Same address as last time." isn't read as the window's own words. A request alone teaches the window nothing: only a payment that the
member approved with their passkey, and that the network didn't turn down, does.

**The name has to be the one the member tapped.** A device on the network needs no altered page to change that, only good timing: it points "Dave's Elevator" at itself, waits until the member has tapped it, and takes the name away, or puts an honest one in its
place, while they type the amount. A page that looked the name up again then gave the window no name to compare, or the wrong one (found by the sixth review; $19.95 reached the reviewer's address). So the page keeps the name with the address from the tap on, gives the window that
one, also when it asks again about an earlier payment, and stops when the node's name for that address changes while the form is open. `checks/app.ts` replays it.

**What it can't catch:**
- **The first payment to somebody from this browser.** There is nothing to compare with. On another phone, in a private window, after the browser's data was cleared (Safari may do that after a week without a visit), or more than 2,000 payments later, everybody is new again. It says so each time, and the member has to check.
- **A name changed to a really different one,** like "Dave's Elevator Co". The page then shows a name the member may take for the old one. The window knows neither the name nor the address and says the last line of the table: a member who has paid Dave ten times should stop there. The same goes for a name that was changed before the member opened the page.
- **A page altered on the farm's Wi-Fi** can still leave the name out, or show one name and send another. The window's own words are still about the address the money goes to.
- **A wrong address from the start:** one the seller never gave, saved by the member or before their first payment.
- **A member who taps "I checked it: use the new address"** without checking. From then on that address is the one it remembers.

A device on the network can also delete or rename names, or fill the 500 places for them. No money moves by that. Names are only the node's: they are on no network and go to nobody but this window.

### Someone on the farm's Wi-Fi
**Could:** read and change the node page, because it is plain HTTP. That makes them "a hostile node", above. A link message altered in its words, page, wallet or network is
refused. **One with their own node's ID in place of the member's is not:** the window shows the ID, and only the member can see it is wrong. The attacker's node could then show the member's
wallet as linked to it. No money moves by that. They can also link **their own** wallet to the node, because the node's API has no login (accepted for now, Ethan, 2026-12-23). When it is the member who links another
BitCorn wallet, the window asks first and shows both addresses. It hears of the old one from the node page. The node then links the new one only if the old one is still the wallet the member was asked about, or none is linked: a window left
open for a while can't take the place of a wallet linked since. A page that was altered can leave the question out, or answer the node in the member's place. Linking **MetaMask** over another wallet asks nothing and shows only its own address.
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
**What closes most of it is outside this code:** point 8 of the list under "The mainnet switch".

### Money brought over from MetaMask
A member with USDC in MetaMask can move it into this wallet with one signature there, no ETH, and one approval here. MetaMask signs USDC's own signed transfer (`receiveWithAuthorization`), and this wallet collects it, as an operation that BitCorn pays for.
Both USDC contracts were read on 2026-12-24, on Base and Base Sepolia. It was run against the real test contract on a local copy, from an account with no ETH (`checks/chain.ts`).

**What USDC itself holds it to:** this wallet as the receiver, exactly the amount signed, half an hour, and once. Only the receiver can use the signature, so a copy of it is of no use to anyone. **What we add:** the window takes only that account's own plain signature over exactly
what was on screen; the server pays only for an operation it can read to the last byte, with a ticket, within the member's day of 40, for a signature that ends within half an hour, and not from an address on the sanctions list. The half hour is counted from the network's newest block, because a computer's clock can be wrong. Without a ticket MetaMask isn't asked at all.

**MetaMask is asked on this page and not on the node's page.** That one is plain HTTP: whoever alters it could have MetaMask sign the money over to themselves. Here the receiver is always the open wallet. The node page isn't told the amount or the account.
**Not stopped:** an altered node page can still ask MetaMask for something by itself, as it could before this wallet existed. MetaMask shows whom the money would go to, and our node page never asks it for a signature that moves USDC without a fee in ETH: only this page does.
**If the answer is lost,** the window doesn't say that nothing moved. It asks USDC whether that signature was used. The node page says that it can't tell, and asks this window about that very request.
**A signature that was given and not used** is forgotten with the window, and ends by itself.
**Where it doesn't work:** where MetaMask isn't in the same browser as this wallet, so on most phones; and for an account in MetaMask that is a contract. Tried only with a made-up MetaMask that signs as the real one does, not with the real extension.

### The same bill paid by two wallets
Neither this wallet nor MetaMask knows what the other was asked for, and nor does another BitCorn wallet of the same member. **The node's page looks at all of them** (`twoWallets.ts`): while a payment by one may have gone, was sent, **and for four weeks after it went**, the same bill isn't
asked of another until the member says that this is another payment. For one that may have gone, the word that it didn't go will do too. That it went is the best reason not to pay again, so it holds just as well: until review H the page let go once the node had read the payment, and a bill could be paid twice. "Another payment" is said for one
opening of the form and kept nowhere. A bill is the same when the address is, and the amount but for BitCorn's fee. All equal payments are one question. The node knows the payments of every wallet that was linked to it (`wentElsewhere` in `bitcornWallet.ts`); while the page has never read them it holds every bill, and after about a minute without an answer the member's own look in their wallets will do. A payment is said to have gone only once the node has read it from the network. A doubt about MetaMask is known only to the browser it was asked in.
**Not stopped:** MetaMask in one browser and this wallet in another, until the node has read the payment; a wallet that was never linked to this node; a member who says that it is another payment when it isn't; a bill that somebody comes back to after more than four weeks; and an altered node page, which can leave the question out.
**This wallet's own payments from the member's other browser** don't hold a bill, they warn (`paidBefore`): paying the same person the same amount again is ordinary. The form and the window tell of those of the last three days, as the window does of its own. A second try comes within those, and a weekly bill doesn't. After three days, or while the node knows nothing of the first payment, nobody warns but the list.
**What a device on the member's own network can do to this,** because the node's API has no login:
- **Take a doubt away.** It can tell the node that a payment that may have gone is "dismissed", or push it off the list with 100 made-up ones for the same wallet, while that one is linked. The page then doesn't ask about that one, until the node has read it from the network, normally within a minute or two. What the network shows can't be hidden so.
- **Ask questions.** Payments it makes up hold the bills they look like. The member answers once for all that are there, and once more when a new one comes.
- **Look like an earlier wallet of the member's.** It can link a wallet of its own for a moment, and pay any address from it. The page then tells of that payment, and that another wallet made it. The warning about a new address stays: only the linked wallet's own payments take it away.

### A stolen phone
**Unlocked, or its PIN known:** the thief is the member. They can send everything: the limits in dollars hold payments, and not money sent out. **Locked:** the passkey asks for the PIN, a face or a
fingerprint each time. The contract itself doesn't insist on that; the window does, twice (it asks for it, and checks the answer says so).
**What the member does, and the page says it in this order:**
1. **Take the lost phone out of the Apple or Google account.** A passkey kept in such an account copies itself to every device still in it, a new one too, and is only as safe as that account. It is the first thing on "Set up this device", before anything is made.
   Whoever skipped it reads on "You're back in" to do it now and then to get back in once more, because the new passkey can have reached the lost phone meanwhile.
2. On another device, use the 12 words or another passkey. That puts a new passkey on and, in the same operation, takes off **every** key but the
   new one, the one approving it and the 12 words. Before anything is made, the page says how many that is, and that they go off on every device, one the member still has too. **If the keys change while the member is doing this,** it says so and shows the new
   figures before they approve; with the 12 words it asks for a tap that it otherwise doesn't need. A key that comes on after that, while the operation is on its way, is found by reading the
   chain again: the page says so and offers to start over. How many it says were turned off is the number that operation took off.
3. **If someone else may have used the wallet, make a new one and send everything to it.** A recovery can't undo all a thief can do. This is said once the member is back in, on "You're back in", and not before: until then they can't send anything out.

If the thief is quicker, the money is gone. There is no freeze, by us or anyone.

**What a thief who had the phone for a minute can leave behind,** with this page or software of their own: a passkey of their own; the member's backup or 12 words taken off; a permission for
someone to take USDC later; the wallet pointed at another contract. A recovery takes off the first. **It can't undo the others.** A USDC permission lives in the USDC contract and
outlasts every key. Finding one means searching the network's whole history, which our Base node allows 200 blocks at a time, so the page doesn't look, and says so. For a wallet pointed at another contract our server
refuses to pay, so a recovery here fails.
**They can put a device of theirs on with this page's own button too** ("Set up one more device"). It takes one unlock of the phone, as sending everything out does. The page doesn't count that key as seen, so the next opening in this browser asks whether that was the member, as after getting back in.
**How the member can notice:** each browser remembers which keys a wallet had when it was last opened there, and says so when they have changed, even if there are as many as before. It can't
notice for a browser that never opened the wallet, or when the thief used that same browser and answered the question.

### Someone who finds the 12 words
They have the wallet, for good. The window can't replace the words. **What the member does:** make a new wallet and send everything to it.

### The limits in dollars
Ethan, 2026-12-30: **$1,000 a payment, $2,500 a member a day, $10,000 a day for everybody together** (`LIMITS.dollars` in `server/limits.ts`). Raising one is a new decision of his. Our server holds to them, and nothing else does: BitCorn's router has limits of its own, far higher.

**What counts** is what leaves the wallet in a payment through BitCorn's router, the fee in it. It is read from the operation that is signed and sent, never from anything said beside it. One operation pays one person once: the router is allowed exactly that amount and takes all of it in the same step, so nothing stays allowed for later. Two payments in one, a larger approval, another of the router's or
USDC's functions, or a byte we don't know, and the whole operation is refused (`describe`).
**How:** in the same book as what it costs, before Coinbase is asked, and to the member whose ticket it came with, whichever wallet it is from. At one number of a wallet only one operation can ever run. So however often it is asked for there, the largest still possible counts. Once something ran, the others go on counting until their own yes has ended, because the network can drop its newest block and run another of them in its place; after that only what ran counts. What never ran comes back about three minutes after it was last asked for, and at once when Coinbase says no; what ran and
failed paid nobody, and comes back when that is known. When something ran and the record doesn't show what, it stays for the day. A day is 24 hours from when it was last asked for, and the book is on the disk.
**When Coinbase never answers** it takes eleven minutes. But a member who in that time uses the same number of the wallet with software of their own has the payment counted for the whole day, though it never reached them and can't have run: the server sees that something ran there, and can't tell that it wasn't this.
**When Base itself is late.** A yes has ended only when the network's own clock says so too, because after a standstill Base can go on from the time it stood at, and run what our clock calls over. It stood still for 116 minutes on 2026-06-25 ([Base's own account](https://www.base.org/blog/postmortem-june-25th-block-production-outage)). While it does, nothing comes back, so a day can be full with payments nobody made, and once Base has caught up it can take up to a quarter of the time it stood still until the timer looks again. Nothing is held for longer than a day after it was last asked for, however long the clock stands still. Sending out isn't counted, so none of this is in its way.
**The window says it before anybody signs:** the size of a payment by itself, a day that is full when it asks for the price.

**Sending money out doesn't count, and has no limit in dollars.** A member can always take all of their money out, one who has reached a limit too. **So these limits don't hold somebody who sends straight to a farmer's address:** the bytes say where money goes and not whose address that is, and our server can't tell a farmer's from the member's own at Coinbase. What holds sending is the number of operations, below.
**Ethan decided on 2027-01-01 that it stays so, knowing the price:** somebody can pay a farmer more than $1,000 by sending, without BitCorn's fee.
**Nor does money brought in count.** The window only ever asks the member's own MetaMask. But an operation made by hand can bring in what somebody else signed over, and that pays this wallet as well as a payment would. It takes that other person's signature, and a ticket.

**What else they don't stop:**
- **More memberships.** The $2,500 is for one membership. Four of them fill the whole day.
- **Holding room without paying.** Looking at a payment on the approve screen is enough to hold its dollars, for about three minutes after the last time the price was asked for. **A screen that is left open asks for nothing by itself,** so it holds them for 3 minutes (Ethan, 2027-01-01; before that it asked anew behind the screen, and held them for 12). Whoever taps more than 90 seconds after the price was asked for waits for a new one before the unlock, and where the fee has moved they see the new figures and have to say yes again. Ten screens of $1,000, opened within the same three minutes, fill everybody's day, without anybody meaning to, and the window then says that today's limit is reached and to try again later. There is room again within minutes.
  On purpose it takes a ticket and the name of a wallet. We expect Coinbase to refuse a payment that the wallet hasn't the USDC for, but that was only tried with our stand-in, which doesn't: count on it taking no money at all. One member can so hold $2,500 for as long as they keep asking, and four of them all $10,000. Then nobody pays through BitCorn, and everybody can still send. We know who they are.
- **Paying oneself.** A member can use up their own day, or four of them everybody's, for BitCorn's fee.
- **What goes without our server.** A key of the wallet can pay and send with other software, as much as it likes. And whoever points a wallet at a contract of their own after we agreed, and hands the operation to another bundler, can have it do something else. They could do that without us.
- **The edge of a day:** what is agreed at the very end can run up to two minutes later, or as much later as Base stood still, and then the next day's comes.
- **A yes of Coinbase's without an end** that we can read (none was ever seen) counts for the day it was given, and could run after it.
- **A Base node that lies:** when it says that a payment failed, or that a wallet's number is still free when it isn't, the dollars are given back though they went. One that is only behind can't do that, because the number and the time come in one answer, of one block (`look` in `server/record.ts`); with it they come back later. And **if the book is ever lost,** what was paid that day is forgotten with it.

**Without our server** a wallet with 12 words can always be emptied (`way-out/`). Every wallet made since 2027-01-01 has them. One with a second device and no words can't: its passkeys work at our address only ("A dishonest or broken Base node, or Coinbase").

### Someone who wants to spend BitCorn's money
See `server/limits.ts`. In any 24 hours, whatever anyone does, the most BitCorn agrees to pay is the four totals added up:
**0.023 ETH, about $34**, plus Coinbase's 7%. (An operation can run up to two minutes after it was agreed. So someone who really spends all of it at the very end of one such day, and again at the start of the next, has both land within 24 hours.) Every operation takes a place at its worst cost before Coinbase is asked to pay for it, in one
book that answers one request at a time. Every call to Coinbase is counted before it is made, the estimates and the sends included; what
became of an operation is read from the Base node, so asking about it costs Coinbase nothing.

**BitCorn pays on a member's ticket,** and counts it to that member wherever they are:

| One member | |
|---|---|
| In an hour | 60 tickets, 300 calls to Coinbase (100 payments) |
| In a day | 40 payments and sends, the payments $2,500 together, 5 recoveries, 3 new wallets with 3 tries each |
| Of each pot at one time | a tenth |
| Ever | 20 wallets that BitCorn remembers as theirs |

What a ticket can't pay for any more goes on as if there were none, where that is possible. So a ticket never leaves a member worse off than having none.

**Without a ticket** it pays for two things, because whoever lost everything may have no node, and a membership may have lapsed: getting back into a wallet, and sending its money out. Putting one more device on is the same operation as getting back in, and counts as one: on the day a member does that, one less is left. Only on a
wallet that a member's ticket once paid for; one that a ticket was to make counts once the network's record shows that our own operation made it. All of one member's wallets share a day of 5 and 10. **But each wallet has its own first 2 and 2, whatever the others have used,** because a wallet counted to a member
doesn't have to be theirs: whoever once held a new-wallet ticket of theirs has made it. From one part of the internet it is only so much:

| From | Calls to Coinbase in an hour, before a yes | Of each of those two pots at one time |
|---|---|---|
| One connection: an IPv4 address or an IPv6 /56 | 60 | a tenth |
| The /24 or IPv6 /48 around it | 180 | a fifth |
| The /16 or IPv6 /32 around that | 600 | half |

A wallet has 9 more calls an hour of its own, for when its neighbours have used those up. A yes adds at most 3 sends, counted for that operation and not for the connection. What is really spent stays counted for the day.

**A stranger can't** be paid for anything: not a new wallet, not a payment, not a wallet no member had. They can name a member's wallet, and that takes the one place that wallet has at its
present nonce, which is the member's own place too: it is never in the member's way. They can't use up a member's day by asking: it is counted in what ran, and in what was handed to us to be sent and not turned away. Only a wallet's own key can sign
either, and before anything handed to us counts, we ask the wallet's own contract whether its key signed it (`assertSigned` in `server/relay.ts`). An ask at a nonce the wallet has used since doesn't count either. They can't learn the sponsor's address (never in an answer, and kept out of the log even when Coinbase repeats it).
**Someone who once held a new-wallet ticket of a member's** has made one wallet with it, which counts as that member's for good. With it they can use up the 5 and 10 that the member's wallets share, day after day. They can't touch the first 2 and 2 of any other
wallet, so the member can still get back in and send everything out. It takes one of that member's 20 places for wallets, until the operator takes it off (`POST /operator/wallets`).
**A member who means harm** can have BitCorn pay for up to about 145 operations a day, with 20 wallets: 40 payments, 9 tries at new wallets, 48 recoveries and 48 sends out. That is some 70 cents at the price of 2026-12-22, and we know who they are. If they hand operations to another
bundler instead of to us, those count only once the network's record has been read, about three minutes later, for the wallet's own 2 and 2 as well, and until then more can slip through. Each still takes three of the calls an hour that a connection has (60) and a place in the pots,
and those hold it. A contract that isn't a genuine wallet gets nothing: we look when we agree, and again just before we pass the
operation on. An owner who points a wallet at another contract after that, or hands the operation to another bundler, can still have BitCorn pay for something else, up to the gas already agreed. The ceiling is the real limit.

**A place nobody uses comes back by itself.** Coinbase's yes lasts two minutes. A minute after it ends the server looks, on a timer, at what ran at that wallet's nonce (`alarm` in
`server/ledger.ts`), and believes only a block from after that end. If it wasn't ours, the place is free, whoever asks next or doesn't. It goes by place and not by request, the longest waiting first, and no request can put the timer off, so neither one wallet asked about
a thousand times, nor a full pot, nor someone who asks without a pause holds up another. When Coinbase never answered, the timer looks 11 minutes after we asked, and if something ran there it is counted. Two kinds of place stay for the whole day, to keep the ceiling true: one whose
yes has no end we can read, and one whose nonce was used while the record doesn't show by what. That can have been ours, left out by the Base node. The timer goes on looking, and gives the place back or counts it once the record says.
**It looks for such a place more and more rarely:** a minute later at first, then each time after a quarter of the time since the yes ended, about 20 times in a day. And all such places together get at most 600 questions to the Base node an hour (`again` in `limits.ts`), 14,400 a day, those waiting longest first; one looked at for the first time never waits for them. So the 27 places that one member could
hold with a ticket at the prices of 2026-12-22 cost about 3,600 questions a day. Until the ninth review each was searched for again every minute: 440,000 questions a day, about $12 on a Coinbase node, for a few cents of the member's. A place that the record explains late is counted within a quarter of the time it was missing, or in the hours after that when there are hundreds (1,000 of them: 20 hours at worst); after a day it
counts no more anyway. The same goes for a place that the Base node gives no answer about.
A wallet's owner can make such places on purpose, by moving the nonce by hand, which leaves no trace in the record. What holds them is the share: the wallets of one member hold no more than a tenth of each of the two pots without a ticket at one time, but for the first 2 and 2 places of each wallet.
Such a place doesn't count for the wallet's own day, because a stranger can have asked for it: until the ninth review it did, and a stranger who asked at each number a member's payments moved on from, while the Base node left those payments out, kept the owner from getting back in without a ticket. It still counts for the share. Five of them and the owner's own no longer fit in it when a
place costs more than 66,000 gwei (40,320 on 2026-12-22). **What the share doesn't hold:** each wallet's first 2 places are its own whatever they cost, or whoever once made a wallet in a member's name could keep that member from getting back in. So a member who means harm, with 20 wallets, can hold more than a tenth of one of those two pots for a day, and more of it the dearer the network is: 15% at 5,760 gwei a place (the test network on 2026-12-26), 47% at
40,320 (the main network on 2026-12-22), and all of it from 100,000, two and a half times that. Then nobody without a ticket gets back in, or sends out, until that day is over; with a ticket, or the 12 words and other software, they do. It takes a week to make 20 wallets, and we know who they are. Fewer wallets for a member (`wallets` in `limits.ts`) would lower it.

**Calls outside, at worst:** 9 to prepare an operation (6 to the Base node, 3 to Coinbase), 4 to send one (and no more than 10 times in an hour for one operation), 3 to say what became of one, 1 for a plain read, none for a ticket, and 36 each time the timer runs (12 places, 3 each). Cloudflare's
free plan allows 50.

### Cloudflare's plan: what a day may take
We are on the free plan (Ethan, December 2026). Its day, for **all** of the account's Workers together, ends at midnight UTC ([Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/), changed 2026-12-23, and [Workers](https://developers.cloudflare.com/workers/platform/limits/), changed 2026-12-22; both read 2026-12-26):
100,000 requests to Workers, 100,000 to objects like our book, 100,000 rows written and 5 million rows read. The rows are counted with the real server in Cloudflare's own runtime (but for one written since: which page came with a ticket first), the requests added up from the code. N is the number of places in the book from the last 24 hours:

| | Requests | Rows written | Rows read |
|---|---|---|---|
| A payment, from opening the window to its end | about 33 (6 are the page's own files) | about 28, and 12 more each time it is asked for anew; 2 or 3 more when it went within three minutes of an earlier price (measured 2027-01-01) | 7.5 × N, and 2 more for each payment among the N (measured 2027-01-01) |
| A wallet made | about 25 | 27 | 7.5 × N |
| Something asked for and never sent | about 25 | 25 | 7.5 × N |
| A look at the wallet | 18 | 0 | 0 |
| A day on which nobody comes | 4 | 4 (the sanctions list) | under 20 |
| Places nobody can explain, at the ceiling above | 0 | up to 24,000 | up to 60,000 |
| **So many payments fit in a day** | **about 3,100** | **about 3,700** | **about 700** |

Rows read run out first, because every place that is taken reads all the others. 700 a day is about 525 members with 40 payments a month each, 70 with 10 a day, or 17 with their whole 40. The $10,000 for everybody is reached long before, unless a payment is $14 or less. **The nodes come before that:** each one with a linked wallet asks the app's own Worker about 500 things a day while nobody looks at the page, and three a minute while somebody does (`app/api/src/base/sync.ts`; until 2026-12-26 it was four a minute, day and night). So if that Worker is on the same account the requests are gone at about 200 such members, whatever they pay, and sooner when many leave the page open.
**And no sum holds against a stranger:** every request to our address counts, also for the page itself, so one computer can use up the day in minutes. That is why the main network takes the paid plan ($5 a month): what goes over is paid for, and nothing stops at the end of an allowance.

**What a member sees on such a day.** Requests gone: Cloudflare's own error page (1027) in place of the wallet. Rows gone: objects that aren't running can't start, so the page opens and says "We couldn't reach the network. Nothing was sent.", and there are no tickets. A payment approved just as it runs out is "we don't know yet", also when it never left, until the wallet is opened on the next day. Nothing false is said, and nobody's money is held: it can be moved with the 12 words
and other software, and with a passkey again after midnight UTC.
**What anybody can ask, plain reads and what became of an operation, writes next to nothing** (`count` in `server/ledger.ts`). Until the ninth review each wrote three rows into the allowance that payments need, and one connection within its limit could use up the day in under seven hours. The count is kept in memory and written down at every fiftieth part of the limit. Cloudflare puts an object away after ten seconds in which nobody asks it anything, and that much is then forgotten:
somebody who knows this, and stops each time, gets about six times the limit.

### The membership token and the ticket: where they go, and what a stolen one does
The **membership token** goes from the treasury to the member's node, and from the node to our own servers, always over HTTPS. The node page never has it: that page is plain HTTP and the node's API has no login, so whatever the page
could read, any device on the farm's network could. The wallet's page never has it either. Our server reads it for one request and doesn't keep it.
**A stolen one** would have to come out of the node, the treasury or our servers. For up to 24 hours it reads what BitCorn hosts for that member (prices, valuation, Daybreak, balances and payments on the chain, and their billing record at the
treasury), opens Coinbase buying pages in BitCorn's name, and gets tickets for any wallet, so 40 payments of $2,500 together, 5 recoveries and 3 wallets a day at BitCorn's cost, counted to that member. Whoever has one and some USDC of their own can so use up the member's $2,500, by paying themselves, and the member can't pay through BitCorn until the next day; they can still send. The wallets it was used for, up to 20, stay that member's after it has ended, each with its own small room without a
ticket. It moves nobody's money.

The **ticket** goes from our server to the node, to its page, and to this window: as a message only this address can receive, or in a posted form. Never in an address, never in a browser's storage. On the farm's own network it travels in plain HTTP.
**A stolen one** for a linked wallet pays only for that wallet, whose keys the thief doesn't have. They can use up its 10 tries, 30 of the member's 300 calls that hour. Asking for payments from it, they hold up to $1,000 of the member's day for about half an hour, 10 tries of three minutes each: at the one place that wallet has, which is the member's own too, so never in the way of paying from that wallet, only from another one of theirs. One for a new wallet makes **one** wallet at BitCorn's cost, and finishes that same one. It
also pays for getting back into wallets known as that member's, whose keys the thief doesn't have, and for no other wallet. Asking to make a wallet that is there already, or having it agreed to and never sent, makes it nobody's. After an hour the ticket is nothing, but the wallet it made stays counted to the member: "someone who once held a ticket", above, says what that does and doesn't do. It never touches another
member's room.

**What this doesn't stop: a device on the member's own network** can ask the node for tickets itself. It can use up that member's 60 an hour, and the 3 new wallets a day, for as long as it likes, and so keep that member from paying through BitCorn, or fill their 20 wallets, after which they can't make another one until the operator has taken some off. If it links a wallet of
its own to the node, BitCorn pays the network fee for that one, within that member's day, in dollars too: with $2,500 of their own paid to themselves, for the fee, the member's payments are over for the day. No other member notices. Getting back in and sending out still work for the wallets BitCorn already knows, from the wallet's own page: that needs no ticket, and each has room of its own.

**When our own key is missing or wrong** (`SUBSCRIPTION_PUBLIC_KEY`), nobody gets a ticket. The server says so in its log, and answers 503 when it isn't a key at all. A key that is one, but not the treasury's, it can't tell from a forged token: then the log says that too, and the node, which has just had the token from the
treasury, puts it down to us. Neither tells a member that they aren't one, and the node asks the treasury for a new token at most every 10 minutes because of it, however many ask at once and whether or not it gets one.

### What the ticket closed, and what is left of it
Before the ticket anybody could fill the pots for new wallets and payments by asking, use up the calls that neighbours behind one address share, and have BitCorn pay for wallets that aren't members'. A member with a ticket
is no longer held up by any of that: what their ticket pays for comes out of pots that nobody without one can take from, getting back in included. Left over, for whoever has **no** ticket:

1. **Filling the pot for getting back in, or the one for sending out, by asking over and over.** By our own arithmetic, at the prices of 2026-12-22 (about 100 places in each, and 3 minutes until one comes back), keeping one full takes about 100 connections in 10 unrelated
   networks, and fewer when fees are high. They have to name about 100 different wallets of members, which can be seen on the network, and for sending out wallets that hold some USDC. It costs them nothing. While it lasts nobody can get back in, or send out, without a ticket; a few minutes after it stops they can. This matters most to
   someone who is racing a thief.
2. **The calls a connection shares** can be used up by a stranger behind the same address (a phone company or a satellite service puts many members behind one). The 9 calls of the wallet itself remain, unless they name that very wallet.
3. **A connection's share of those two pots** can be held by a stranger there who names about nine wallets of members, for as long as they keep asking. From an unrelated connection it works at once, unless the whole pot is being filled (1).
4. **If the book is ever lost** (Cloudflare's storage), it no longer knows which wallets are members'. A member with an active membership puts their linked wallet back by using it once from their node. Any other, and anyone without a membership, can only use the 12 words with other software until then.

A node whose membership is active isn't held up by any of the first three. Members' money stays safe through all of it, and the 12 words, while they are still on the wallet, work with other software.

### A dishonest or broken Base node, or Coinbase
**It can't make a payment look unsent by saying nothing:** "never" takes the wallet's own number, read from the network it is meant for (gap 2). A false number, given on purpose, still can, and whoever believes it can pay twice. We ask one node only.
A wrong balance or a wrong fee on screen: the router can't take more than 1%, but the window doesn't check the figure it was told. A wallet said not to be finished, or its keys to have changed. It never says on such an answer that a
wallet holds no money or that a passkey can be deleted. The total that leaves can't change. Coinbase can refuse to carry a payment, for
everyone or for one member. The 12 words work with any other software that knows this wallet contract, so nobody can lock a member out for good while the words are on the wallet. Any one passkey can take them off.
With two passkeys and no words, as a wallet could be made until 2027-01-01, the member **does** depend on our address staying up: passkeys work nowhere else.

## Known gaps

1. **The fee.** The router has no "at most this fee". The window reads the fee just before signing, and again after signing and before
   sending, and stops if it moved. What is left is the few seconds between sending and the network running it. The most it could cost the
   seller is the difference up to 1%. What leaves the member's wallet can't change. Only the 2-of-3 Safe can change the fee.
2. **"Did it go?"** The window says "nothing was sent" only when it is known: it never left this browser, it was turned away before it could run, for a reason that is
   about the payment itself, or the network's own record shows that it didn't run and can't any more. Any other answer, or none, and the window
   looks in that record for up to 160 seconds. If the record still doesn't settle it, the window says it doesn't know.
   **A search that finds nothing is no proof** (`outcome` in `server/record.ts`). Until 2026-12-26 it was taken for one, and a Base node that left a payment out of its answer made this window say that the network never took it. The proof is the wallet's number (its nonce), which the network moves on with every
   operation that runs. "Never ran" is said when that number was still free in a block more than 30 seconds after the end of the sponsor's yes, or when another operation is found that used it. The network's name, the block's time and the number come in one answer, of one block, so a node of another network, or one that is behind, can't give it.
   A number that was used, with nothing found that used it, is "we don't know". So is everything about a payment whose yes has no end we can read, unless another operation used its number. "The network turned this payment down" waits until that is 30 seconds old too, or until the yes has ended: the network can drop its newest blocks, and in another one the same payment could work.
   **With a node that doesn't keep the state of older blocks** a payment that went is still found: the search goes on without it (until the ninth review it stopped there, and such a payment was "we don't know" for good). What such a node can't settle is one that never ran and is looked up only after a later one has used its number: that stays at "we don't know",
   unless the later one came within minutes. One that ran and failed is named after about 2 minutes instead of about 40 seconds.
   **Every payment and send is written down in this browser right before it goes.** The next time the
   window is opened, for whatever reason, it looks up those nobody has settled and shows them before anything else. On the wallet's own page those of the open wallet stay in sight above its money until they are settled, with a button that looks again. One that isn't settled is never forgotten to make room.
   **And that record is on the disk before anything leaves** (`src/disk.ts`, `noteLeaving` in `window.ts`). localStorage alone isn't enough: Chrome and Firefox keep what is written there in memory at first. Killed right after a payment left, both remembered that it was asked for and not that it went, and the window said "This payment hasn't gone" (the sixth review of the simple
   wallet, in Chrome; seen in Firefox 156 on 2026-12-26 too). So the record also goes into IndexedDB, by a write that is only done when it is on the disk (`durability: "strict"`, 6 to 20 ms here), and comes back from there when the window is opened. Seen to survive a killed browser in Chrome, Firefox and WebKit. A power cut, Android and an iPhone weren't tried.
   How a payment ended is never kept there. So the two memories can only disagree in one direction: a payment that is over can come back as one that may have gone, and is then looked up. Never the other way round.
   **Where that can't be done,** in a browser without IndexedDB, one too old to know a strict write, with a full disk, or when the disk hasn't answered in 3 seconds, the approve screen says so and what it means, and the payment can be made. Of a payment that was asked for before, such a window says that it doesn't know what came of it. When only the write itself fails, or takes over 8 seconds, the payment is
   stopped, unsent, and a new request can send it. An ordinary private window can do it all, in memory. When it is closed or dies, everything in it is gone, the note that a payment was asked for too, so the wallet says that it doesn't remember.
   **Loading the page again never asks again for something that already left.** Safari's reload button sends the node page's request a second time. The record says which request it was for, so the page shows what became of it instead, also after
   the network confirmed it or turned it down. A new request from the node for the same send is a new send: only a payment has a reference that tells the two apart. That record comes through our server (see "What the window trusts").
   **Brought back from the browser's memory by Back or Forward, this page starts anew** and doesn't offer what was on it: it can have been paid or cancelled in another window meanwhile. Our `no-store` already asks browsers not to keep it. Seen on 2026-12-24, going back to the node page and forward again:
   Chromium 148 never keeps it; Firefox 156 would without `no-store`, and then this step does it. Safari itself wasn't tried. An answer takes this page's place in the browser's history, so Back never leads to a page that has answered.
   **Every "no" of the window goes through one check** (`sayFor` in `window.ts`), on a screen of its own, under a button, or when the unlock is cancelled. If the payment has left from another window of this browser, it says that instead, also when it leaves
   after the "no" was put on screen. While another window has it open, or had it and never said how that ended, this one says only that it wasn't sent from here.
   **When the window tells the node page that nothing was sent, that holds for every request made before it** for the same payment: those open in other windows, those whose window is still loading (the page numbers its requests, `nth`), and the same request loaded again. None of them sends it any more
   (`takeBack` in `money.ts`). Asked for anew, it is a new try, and a "no" from a request that was already over doesn't stop that.
   **A move out, or money brought in, has no reference, so nothing but its own request can settle it** (the sixth review: a move whose answer was lost, started again and cancelled, was called "still in your wallet", and the next try sent it twice). The node page keeps each one in doubt by its request's id (`moves.ts`),
   whatever is said of a later one, and asks this window about that very one.
   **This window itself tells of the same money to the same address, for three days, whether or not anybody was ever in doubt about the first** (`doubled` and `RECENT_MS` in `money.ts`): on the approve screen, for a payment, money moved out and money brought in, with the day and the time. It goes by its own record and not by what the page says. The page can have lost the answer,
   be closed, be another tab, or be open at the node's other address, where a browser keeps a separate memory. Until the seventh review it told only of one whose end *this window* hadn't known, and this document said that it told of every one: a move that went, and whose answer never reached the page, went twice without a word.
   Three days, because a second try can wait for the next day, or for the Monday after a Friday. A weekly or monthly bill stays quiet, paid three days early too. Somebody who pays the same amount to the same address every day sees the line every day. One that nobody had settled is told of for as long as it takes: until the member has approved another one with it in front of them, or has asked what became of it.
   If another window sends the same money while this one is open, this one starts over and tells of that first (`writeDown`, `whileOpen`).
   **Not caught:** a second try after more than three days, when this window knew that the first went; another amount, a cent more is enough; another browser; or this browser's data cleared in between.
   When this browser doesn't know of an earlier request, because its data was cleared or that window never loaded, it says so, on screen and to the page (`noMemory`), and its no doesn't count for that one, a payment or a move. Nobody but the member can find out then, unless the network or the node's list still shows the payment. The page says that, says where to look, and lets them take the row off its list at once; beside that button it says that the money may still have gone.
   A page whose own data is cleared while it is open goes on counting from the request it shows, so the wallet, cleared as well, doesn't take the next one for the first.
   On a computer a window that is closed before it was given the request ends it for certain: nothing was sent. Only the page that asked, and sees it closed, knows that. **That page loaded again in those seconds (12 at most, while the ticket is fetched), or a copy of its tab, can't know it,** so it says that the money may have gone:
   the first tab can still hand the request over. **What that costs the member:** when nothing had left, there is still a payment or a move in the list that may have gone. The wallet doesn't remember it, so asking it doesn't help. They have to look for themselves whether it came, and take it off the list by hand. In one tab the page can't see whether the wallet's page ever loaded, so there it asks.
   A window that is simply closed ends its own request and no other. **The node's page says "nothing was sent" only while every request this browser ever made for that payment is over, in whatever tab** (`askedHere.ts`), and the node's list, whole for long enough, doesn't have it. The list isn't waited for:
   - **when the only request there was has ended,** or the newest one after others that are known to have sent nothing. It ends by the wallet's no, or because its window said that nothing had left and was then closed. The window says "sending" before a payment leaves, and the page hears that before it sees the window closed: 486 windows closed at that very moment, with the page frozen for up to 3 seconds, in Chromium, Firefox and WebKit, and it was heard each time.
   - **when the wallet's no answers for every request by itself** (`all`). Four things have to hold: it has a note of each, from the first on (`knowsAll` in `money.ts`); its no covers the newest one the page knows of (`walletKnows` in `walletTrips.ts`); its own note is still there (`knewBefore` in `window.ts`); and each was taken up when a record was sure to be on the disk before a payment left (`onDisk`, `noteLeaving`), with a disk that can be read now.
     **What that gives up:** if a fault of ours ever lost a record, the list no longer holds the sentence back. It still corrects it, once the node lists the payment, a minute or two after it left.
   A payment the node lists as "may have been sent" never counts as asked for the first time, also when this browser's own count is gone. When the node still lists one that this browser is sure about, the browser has forgotten a request when it died: it isn't sure any more, and counts that one too (`askNext`). It takes the words back when any tab asks again, and as long as the node calls the payment "may have been sent", its row stays.
   **A tab that comes back after a crash** can know of a request that this browser's own count has lost. That one is counted then, and nobody is sure of the payment any more (`knowsOf`). And no doubt on the page ends in "nothing was sent" before both of the node's lists, of payments in doubt and of settled ones, have been read (`read` in `stillTrue`), or when they can't be. Until the eleventh review such a tab said so from its first moment, of money that had gone. The wallet's own no waits for no list.
   What that costs: a member who had cancelled in that last minute is asked whether they approved it, until they look in their wallet once. Left over: when the tab's own note is older than the lost request, the page can still say "nothing was sent" for some 15 seconds, while the node moves the payment from one list to the other, or after the member takes the row off by hand.
   **A node page that Back brings from the browser's memory** last said "nothing has left your wallet yet". The answer went to a page loaded after it. So it goes by what the page after it wrote down in this browser, for a payment (`askedHere.ts`) and for USDC sent out (`moves.ts`), and by the node's list; with neither it says that it can't tell (`resume` in `node-client.ts`, `unclear` in `walletTrips.ts`).
   **How the page knows that a payment didn't go** (`tradeRef.ts`): from its node, and it never searches the network itself. The node reads every block twice, the second time when it is 30 to 62 minutes old, and says up to which block its list of payments is whole, for which network and which router (`complete_to`, `docs/API.md`, "How far the settlement history has been read").
   A payment is missing only when that is for this network and for the router the node named when the payment was asked for, when the block was made more than 85 minutes after the last time it was asked for, and when the node, asked after that, doesn't list it. It can't have left later: only a ticket pays for a payment, a ticket is good for an hour, and what it paid for runs within two minutes or never. The rest, 23 minutes, is for wrong clocks.
   When the block was made is one plain read of the network's public node, about every half hour while a payment is in doubt. The member's node makes it, together with one that asks which network answers, and sends the time along (`made_at`), and the page makes it itself when the node hasn't: until 2026-12-26 only the page did, and a member whose browser can't reach that node, behind an ad blocker for the whole house for instance, stayed in doubt for good. The node sends no time from another network than its own, or from one that doesn't say which it is: a `BASE_RPC_URL` left over from the test network gives times 104 days ahead, and each payment was missing at once (the eleventh review). The page takes no time that is more than ten minutes in its future, from its node or from the network. With no answer to either, no promise yet, or another router, it isn't known, and the row says so, with a link to the wallet on BaseScan.
   **So it takes about two to two and a half hours** (115 to 147 minutes with the page open) from the last time a payment was asked for until the page says "nothing was sent" of one that needs the list: one of whose requests the wallet can't answer for, such as one between two others that never reached it. Asking the wallet about it once more starts that time anew. With the page opened only now and then it can take about 20 minutes more: with nobody looking, the node's loop runs every 10 minutes, so each half hour that a block waits for its second reading can become 40 minutes. It takes longer after a restart of the node, or while the node reads the past for the first time. Until 2026-12-26 the page searched the network from the member's browser. On the test network that took seconds. On the main network the public node refuses such searches, so there the page could never say it.
   **A payment that went shows as paid once the node lists it,** a minute or two later, whatever the wallet did or didn't say.
   **The node believes a "sent" until its list is whole up to ten minutes later** (`listIsWholeTo` in `bitcornWallet.ts`), 40 to 90 minutes after it was said. Then one that isn't listed is "may have been sent" again. When nobody can tell it when a block was made, the "sent" is believed for longer. Neither says that nothing was sent.
   The node's API has no login, so any device on the farm's network can call a payment sent. For that long the list shows it as paid. The page's own panel doesn't go by that: it says "You paid" when the wallet has told this browser so, or when the node lists the payment.
   The "sent" is noted by the node's own clock. When that is more than about 40 minutes slow, a right "sent" is doubted for the minute or two until the node lists the payment.
   **What this rests on:** the Base node behind the app's own Worker. When it leaves a payment out both times, the list is called whole without it. Then only the rule that every request has to be over stands between that and "nothing was sent".
   **When the router is ever replaced,** the page can't tell which one the wallet pays through: it notes the one its node names. So publish the wallet with the new router first, and move the app's Worker within the hour after it. In between, or the other way round, a payment can go through one router while the node's list is whole for the other.
   **It goes by clocks.** A payment that went is called missing when the browser's clock is more than 20 minutes slow and the payment left at the very end of its ticket's hour, or when that clock is more than 85 minutes slow and the node's list hasn't moved on for more than 75. For a payment asked for only once the node's clock has to be as slow too. The same when the network's public node gives false times that aren't in the future. A fast clock only makes it take longer. With one that is more than about 40 minutes slow the page often can't tell: the block then lies in its future.
   In all three every request ever made for that payment still has to be over before the page calls it unsent: by the wallet's no, or because its window said that nothing had left and was then closed.
   The wallet's no is right as long as the wallet remembers those requests. When it doesn't, its no ends its own request only, and the page says that it can't tell. Until the eighth review the page let such a no end all requests for a payment, and this document said that it was right by itself: a payment that went was called unsent, and could be paid a second time.
   The price: a payment that never reached a phone's wallet, asked about and cancelled there, can only be taken off the list by hand, as a move.
   **It looks at what it remembers when it says no, and not only when the request came in** (`stillKnown` in `money.ts`; the ninth review). Data cleared while a window was open took the note of what another window had sent with it, and that window's no still counted for every request: a payment that went was called unsent, in a real browser too.
   And the page asks its node how far the list is whole before it reads the list (`lookInList` in `tradeRef.ts`): the other way round, a payment that the node finds between the two would be missing from a list that is then called whole.
   **The same request loaded again after the data was cleared** was taken for a new one, in one window alone (the sixth review of the simple wallet; this document said that it took three): a phone's Safari sends the request once more when the wallet's page is loaded again, the wallet offered the payment that had gone, and its Cancel was "Nothing was sent".
   Now the page's own place in the browser's history says that it had this request before (`took` in `window.ts`). That isn't part of a site's data, so it stays when the data is cleared; seen in WebKit on 2026-12-26, a real iPhone wasn't tried. And our server says with its price whether another page of the wallet came with the same ticket first (`usedElsewhere` in `server/ledger.ts`): a ticket is for one request, so that one was open there before. When the ticket has ended and is forgotten, nobody can say so, and that isn't taken for a first time.
   Then the wallet says that it doesn't remember, and its no is "we don't know" for the page, about this very request too. A no before our server has given a price goes by the browser's history alone: the member cancelled earlier, or the price was refused. Taking every such no for a doubt would leave a member in doubt for good after an ordinary failure.
   Still open: when the window of the very first request loads only after the data was cleared, the wallet thinks that it remembers from the start. That takes two windows for one payment, a lost answer, and data cleared in between, and the first window's ticket wasn't used, so our server can't tell either. The page's own count still holds: a payment that it asked for twice is called unsent only when every request is over and the node's list doesn't have it, or when the wallet knows of each.
   When a request in between is the one it has no note of, the wallet says on screen that it doesn't remember (`missesOne`), and not "This payment hasn't gone". Its answer to the page is the same as before. Two things it can't see: what that first window itself is about to approve, and a move asked for again, whose requests share one note.
   Left over: when a browser itself copies a tab that has a posted request in it, two windows share one request, and one can say "nothing was sent" while the other still can; it corrects itself when the other one sends.
   **Another browser or a private window doesn't know what this browser sent,** and neither does this one if its stored data is cleared: Safari may do that after a week without a visit.
   **Nor does a browser's profile copied to another computer, or put back from a backup,** while a payment is open or in doubt: it gives the same number to another request and believes that it knows of each, so it can say "nothing was sent" at once of what the other one sent, until the node lists the payment.
   A window that a page opened, and whose data was cleared while it was open, can't send any more (`writeDown`): another window's "no" can have been said that it doesn't know of.
3. **The sanctions check** says "not listed", never "safe". It is in our server, so it only guarantees that BitCorn doesn't pay for the
   transfer. A list older than 7 days stops payments. A wallet being made or recovered doesn't wait for it.
4. **Our Base node's allowance can still be used up from many connections at once.** In an hour one connection has 5,000 plain reads (`/rpc`), and 1,000 questions to `/sponsor/status` of up to 3 calls; the blocks around it 3 and 10 times that; everybody together has no limit. A payment takes about 20 plain reads and a look at the wallet about 12, so six members behind one line can
   each make a whole day's 40 payments in the same hour. Over it, the window says that too many requests came from this connection, and to try again: never anything about a payment. A phone company that puts very many members behind one address could reach it, or a stranger there on purpose. **A send with a false signature** costs 3 calls too, before anybody can know that it is false. Until 2026-12-29 nothing counted those: 400 of them were 1,200 questions, from somebody with no ticket and no key. Now one operation can be brought to us 10 times in an hour (`triesPerOperation`). That goes by the operation and not by the connection, so no neighbour can use it up for a member,
   and past it the answer is "we don't know", never "nothing was sent": one of those before may have gone. The operations themselves are held to so many for a connection, a wallet and a member. A Cloudflare rule should cap all of it, and the node's own account a day's cost: points 1 and 2 under "The mainnet switch".
5. **Internet addresses** are kept of everyone who opens the wallet, to count plain reads and questions about what became of an operation, and of whoever comes without a ticket: for about an hour to count calls, and for up to a day with a place in the pots. They are cleared when the next such thing is counted after that. With a ticket the member's node ID is kept as well, for a day, and which wallets were theirs, for good.
6. **Words typed on a device that is already compromised** are lost. Getting back in with a second device doesn't have this problem.
7. **The older passkey standard on some Windows 10 PCs** isn't supported by the contract. The window says to use a phone or a security key.
8. **Very many keys.** One recovery can take off about 80 keys by the size our server accepts, but when a passkey approves it, the gas limit comes first, at about 45 to 50 (the review's measurement; we tried 13). A thief who first added more
   could make our server refuse it. The 12 words, if they are still on the wallet, work with other software. A wallet with a second device and no words has nothing else.
9. **A recovery takes the good ones off too.** Nobody can tell which passkey was lost, so a member with passkeys on three devices sets the others up again.
10. **A passkey that is gone still counts.** The chain shows which keys may open a wallet, not whether a device still has them. "2 passkeys" can be one, if the other was deleted from its device. So the node hears "it opens on this device" only after this device has unlocked it by itself, there and then, and the wallet's own page shows the money without having tried.
    **Another phone, by its QR code, or a security key opens it on any computer,** and until 2026-12-29 the node heard "on this device" then too: whoever believed that could give the old phone away. The browser says who answered (`authenticatorAttachment`), and we go by that. One that doesn't say counts as this device.
11. **Money moved out, or brought in, is kept by the node page in its own browser** and not on the node, where any device on the farm's network could take a doubt away. Another browser, or this one once its data is cleared, doesn't show it. The balance comes from the network and is right everywhere.
12. **A mistake on the paper with the 12 words** shows only when somebody checks. All 12 are asked for once, when the wallet is made, and whoever puts it off is told so on the wallet's own page, where they can be checked at any time. That a member has the right paper is known to one browser, and only as "right" or "later", never the words. New words on screen make that void. The words can't be copied from that screen or pasted into that check, because then it would pass with no paper at all. A photograph of the screen, and a keyboard that puts in a whole text without calling it pasting, still get by. Nobody can be made to check.
13. **Without BitCorn's page a wallet with 12 words can be emptied** with [way-out/](way-out/README.md): a script of one file that needs nothing of ours, run on local copies of both networks, and against a node that fills in no transaction, or refuses to without the ETH. It takes a computer and a little ETH, and no member knows of it yet. MetaMask shows $0 for the same words, and people who promise to "recover" a wallet want them.
14. **Not tested:** points 1 to 5 under "The mainnet switch", a real security key, a passkey copying itself between real devices, Cloudflare's real timers, a screen reader, a browser that dies on a phone, a power cut.

## The mainnet switch

`MAINNET_ON` in `src/config.ts`, off. It is in the code and not a setting, so turning it on is a reviewed change to the published files.

**What must be true before it is turned on.** This is the only list. Nothing in this repository shows that any of it is done.

1. **The Base node.** `RPC_URL`, a secret that Ethan sets on the production server, leads to a node that answers searches (`eth_getLogs`, 200 blocks at a time) and still knows the state of blocks of a day ago. Coinbase's own Base Mainnet node is the plan. Ethan checked it on 2026-12-28 with a script of ours that only reads: it is the right network, it answered a search of 200 blocks for the wallet contract's payments, and it gave the state of a block a day old.
   **Still open:** nobody has seen it work from the server itself, and we found no limit on its cost in Coinbase's documentation, so a limit on what it may cost in a day is still to be found or made.
2. **Cloudflare's paid plan** ("Cloudflare's plan", above), and the server published once more after the change: what was published before keeps the free plan's 10 ms of computing for a request. With a rule at Cloudflare that caps the requests from one address, and an alert on the cost. Not a spending limit: that one stops everything, like the end of the free plan's day.
3. **The real sponsor.** `SPONSOR_URL` for the main network. A wallet made, a payment, money moved out and a recovery, each once.
4. **A real phone.** An iPhone in Safari and an Android phone: a wallet made, a payment, one approved after more than two minutes on the screen (the unlock then comes a few seconds after the tap, and Safari may not like that), one more device put on, and getting back in with the 12 words.
5. **The real MetaMask.** Money brought over once, on a computer.
6. **The treasury's key.** `SUBSCRIPTION_PUBLIC_KEY`, the same as on the app's own Worker, or nobody gets a ticket.
7. **The app's own Worker** reads the main network, from a provider that answers searches there too. The node's list of payments comes from it, and the page goes by nothing else: without it no payment is ever called unsent that needs the list, and one whose answer was lost never shows as paid.
8. **The address.** No name under `wallet.bitcornlightning.com`, ever (a wildcard DNS record counts as one); a hardware key on the Cloudflare and registrar accounts, a registrar lock, a CAA record for the domain, one person allowed to publish, and something outside Cloudflare that fetches the page every few minutes and raises an alarm when a hash changes.
9. **A review** of what was changed after the eleventh one, by somebody who didn't make the changes.
10. **The way out without us** (`way-out/`): tried once on the main network with real cents, starting with no ETH at the words' address (what a real Base node says then is not known yet), and put where members find it when none of our servers is there.
Built already: a wallet made on the test network isn't taken for one on the main network, where with a second device nobody could ever open it. A browser remembers its wallet for each network apart, so one from the test network doesn't stand in the way there. The same goes for its list of payments, on the disk too, and its notes of who asked for them (`storeName` in `config.ts`): until 2026-12-29 a payment of test money made the first real one to somebody say "Same address as last time". `checks/` follows the switch, the local copy of the network included, so the switched-on build can be tried before it is published. The app keeps the network with a linked wallet, counts one from another network as not linked, and buys nothing on a test network.

**Without 1** every payment there ends after 160 seconds with "we don't know if this went through", also when it went at once, and its place in the book is held at its highest cost all day: Base's public node for the main network refuses every search (measured 2026-12-26: code -32011), and the server learns that a payment went from nothing else. The test network's public node does answer them, so a test there doesn't show this.
The server says so in its own log, once a minute at most, when it is refused a search or finds the node on another network, with the node's code and never its address: look for `[record]`.
While it is off the window opens no wallet on chain 8453, signs only for 84532 even if our server's answer names another network, and the server refuses a mainnet sponsor.

## To check it yourself

`npm test` runs the rules and the real server in Cloudflare's own runtime. `checks/` runs it all against the real contracts and in real browsers.
`checks/attacks.ts` replays the reviews' attacks on the window; those on the book are in `test/server.test.ts`. `checks/app.ts` runs it in the app itself.
