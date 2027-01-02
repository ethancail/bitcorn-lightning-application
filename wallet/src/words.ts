// Every sentence a member reads in the wallet window. Ethan approves these; nothing is
// worded anywhere else.
import { LIMITS } from "../server/limits.ts";
import { MAINNET_ON } from "./config.ts";
import type { FailureCode, WordsFound } from "./failure.ts";

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const limit = (amount: number) => `$${amount.toLocaleString("en-US")}`;
/** Where USDC has to be sent on. */
const BASE = MAINNET_ON ? "the Base network" : "the Base Sepolia test network";
/** What came on a wallet and went off it since, without the part that is none. */
const waysChanged = (on: number, off: number) =>
  [on > 0 && `${count(on, "new way")} to open this wallet ${on === 1 ? "was" : "were"} added`, off > 0 && `${on > 0 ? off : `${count(off, "way")} to open this wallet`} ${off === 1 ? "was" : "were"} turned off`].filter(Boolean).join(" and ");
const UNLOCK = "your face, a fingerprint or a PIN";

export const T = {
  testBanner: "Test network. No real money.",
  asked: (page: string) => `Asked by your node's page at ${page}`,
  cancel: "Cancel", close: "Close", back: "Back to BitCorn", again: "Try again", next: "Next",
  working: "One moment…",

  // Opening
  leavingTitle: "Going back to your BitCorn page", leaving: "If it doesn't open, your node may be off.",
  waitingTitle: "Waiting for your node", waiting: "Your BitCorn page should show up here in a moment.", openHere: "Open my wallet here instead",
  createTitle: "Create your BitCorn wallet",
  create: `You'll open it with ${UNLOCK}. BitCorn can't open it or move your money.`,
  haveOne: "I already have one", lostPhone: "I lost my phone",
  /** Wherever the word is on a screen, this is too. */
  passkeyIs: "A passkey is how one device opens your wallet: your face, a fingerprint or its PIN.",
  almostTitle: "Almost done", almost: "Your wallet is ready. Your node is about to ask you to link it.",
  openTitle: "Open your BitCorn wallet", openText: `Unlock it with ${UNLOCK}.`, openButton: "Open my wallet",
  /** The node asked whether it opens on this device, and another one opened it, or a security key. Nothing is wrong with that. */
  awayTitle: "Opened with your other device or key", away: "That works whenever you have it with you, so keep it. This device may not open your wallet by itself yet. If you want it to, set it up here.",
  useTitle: "Use this wallet?", useText: "Your node's page will see this wallet's address. This moves no money.", useButton: "Use this wallet", useOther: "Use a different wallet",
  /** This browser remembers one, and the network doesn't show it. Why, nobody can say. */
  notShown: "We can't see your last wallet on the network right now, and that changes nothing in it. Try again in a few minutes. Make a new one only if you never finished that one.",
  openOther: "Open another wallet", openOtherText: "If your device shows more than one, look at the names: each has the start and the end of its wallet's address, and the day it was set up.",
  /** Under a failed unlock, above the two buttons it names. */
  cantUnlock: (way: "words" | "device") => `If it keeps failing, this device may have lost what opens your wallet. Then use another device you set up, or tap “I lost my phone” and use your ${way === "words" ? "12 words" : "second device"}.`,

  // Recovery, set up first
  choose: "First, a way back in. If you lose this device, it's the only way to get your money back. BitCorn can't do it for you.",
  chooseWords: "Write down 12 words", chooseWordsText: "On paper, kept somewhere safe and away from this device.",
  wordsTitle: "Your recovery words",
  words1: "Write these 12 words on paper, in order. Anyone who has them can take your money, so don't photograph them or save them on a device.",
  /** Also what "Show me the words again" leads to: so never "these words are new" here, or someone could cross out the right paper. */
  words2: "BitCorn doesn't keep these words and can't replace them. Next we'll ask you to type them from your paper, to check. Stay here until your wallet is ready. If you leave and have to start over, you'll get 12 new words: cross these out and write down the new ones.",
  wordsNode: (host: string) => `Once your wallet is made, your node never needs these words. If you ever have to type them again, open ${host} yourself first, not through your node.`,
  wordsDone: "I've written them down",
  checkTitle: "Check your words", checkAll: "Type all 12 from your paper, in order, with a space between them. A mistake is easy to put right now, and not once you've lost your phone.",
  noPaste: "Pasting is off here, because this checks your paper. Type the words from it.",
  checkTwo: "Check only two now, the rest later", checkWord: (n: number) => `Word ${n}`, showWords: "Show me the words again",
  passkeyTitle: "Set up your face, fingerprint or PIN", passkey: "This is how you open your wallet every day. Your phone may call it a passkey.",
  sharedAccount: "Do you share your Apple or Google account with somebody? Then their devices may be able to open your wallet too.", passkeyButton: "Set it up",
  settingUp: "Setting up your wallet…", settingUpText: "This takes a few seconds. BitCorn pays for it.",
  readyTitle: "Your wallet is ready",

  // One more device, from the wallet's own page. Under `oneMore`, and then `tryNewTitle`
  addDevice: "Another phone, a tablet or a security key can open this wallet too. Whoever can unlock it can move your money, so keep it somewhere safe. Keep your 12 words all the same: if BitCorn ever closed, only they would still work.",
  second: "Your phone or computer will ask where to save it. Pick another phone or a security key, not this device.",
  tryAdded: "Unlock with the new device once, so we know it works before it's added to your wallet.", tryButton: "Try it",
  adding: "Turning on your other device…", addedTitle: "Your other device opens this wallet now",
  added: "Nothing was turned off, and your money stays where it is. The next time you open your wallet here, we'll ask if it was you who added it.",

  // Recovering
  recoverTitle: "Get back into your wallet", recover: "Use your 12 words, or another device you set up.",
  recoverWords: "Use my 12 words", recoverDevice: "Use another device I set up",
  typeTitle: "Type your 12 words", type: "In order, with a space between them. Only ever type them on this page.",
  /** Only in a window or tab that a node's page opened. */
  typeNode: (host: string) => `Safer: close this, open ${host} yourself, and tap “I lost my phone” there.`,
  replaceTitle: "Set up this device",
  /** What a recovery turns off, by kind, before anyone makes or approves anything. `by`: what the member opened it with. */
  turnsOff: (by: "words" | "passkey", passkeys: number, other: number, twoDevices: boolean) => [
    passkeys > 0 && `This turns off ${count(passkeys, by === "words" ? "passkey" : "other passkey")} on this wallet, on every device, even one you still have.`,
    passkeys > 0 && twoDevices && "That includes your other device, the one you aren't using now: it won't open this wallet any more.",
    other > 0 && `It turns off ${count(other, "key")} that BitCorn didn't make.`,
    passkeys + other === 0 && "There is no other passkey to turn off. The new one is added.",
  ].filter(Boolean).join(" "),
  stays: (by: "words" | "passkey", words: boolean) =>
    `After this, only the new passkey${by === "words" ? " and" : words ? ", the one you just used and" : " and the one you just used"}${words ? " your 12 words" : ""} will open it. Your money stays where it is.`,
  stolenPhone: "Lost or stolen phone? Remove it from your Apple or Google account first, from another device. Until you do, a new passkey can copy itself to that phone.",
  /** Once the new passkey is there, it is too late for "first". */
  stolenPhoneAfter: "Lost or stolen phone? If it's still in your Apple or Google account, take it out now, from another device. Then tap “I lost my phone” once more and get back in the same way: the new passkey may already have copied itself to that phone.",
  stolenWallet: "If someone else may have used this wallet, getting back in isn't enough. A thief can leave behind more than a key, like a permission to take USDC later, and this page can't see or undo that. The safest step is to make a new wallet from your node and send all your money to it.",
  /** They picked the device they had just opened the wallet with, or another one that has the same passkey. */
  sameDeviceTitle: "That device already opens your wallet",
  sameDevice: (way: "words" | "device") => `It opens with what you just used, so there's nothing to set up on it. Nothing was changed, so a lost phone can still open this wallet too. ${way === "words" ? "To turn that one off, tap “I lost my phone” again and use your 12 words." : "To turn that one off, set up one more device: another phone, a tablet or a security key."}`,
  oneMore: "Set up one more device",
  tryNewTitle: "Try it once", tryNew: "Unlock with it, so we know it works before anything else is turned off.",
  approveOldTitle: "Now approve it", approveOldButton: "Approve",
  approveOld: "Use the device you already had. This turns on the new one. It moves no money.",
  /** Only when the keys changed between "Set up this device" and here. */
  changedNow: (on: number, off: number) => `While you were doing this, ${waysChanged(on, off)}. If that wasn't you, someone else may be using this wallet right now.`,
  recovering: "Turning on this device…", recoveredTitle: "You're back in",
  recovered: (off: number, away: boolean) => `${away ? "Your new device or key opens your wallet now." : "This device opens your wallet now."} ${off === 0 ? "No old passkey was turned off." : off === 1 ? "1 old passkey was turned off and doesn't open this wallet any more." : `${off} old passkeys were turned off and don't open this wallet any more.`}`,
  keysLabel: "What opens this wallet",
  /** Never without `passkeyIs` beside it. */
  keys: (passkeys: number, words: boolean, other: number) => [
    count(passkeys, "passkey"), words && "your 12 words", other > 0 && `${count(other, "other key")} that BitCorn didn't make`,
  ].filter(Boolean).join(" and "),
  keysHint: "Is that more than you set up? Tap “I lost my phone” below. It turns off every passkey but the new one and the one you use there.",
  noWayBack: "This wallet has no way back in: the 12 words or the second device it was made with don't open it. Send your money out, then make a new wallet from your node.",
  /** The only alarm there is for a stolen wallet. */
  changedTitle: (on: number) => (on > 0 ? "A new way into your wallet was added" : "A way into your wallet was turned off"),
  changed: (on: number, off: number) => `Since you last opened it in this browser, ${waysChanged(on, off)}.`,
  changedText: "Did you set up another device, or get back in after losing one? If not, someone else may be able to open this wallet and take your money.",
  changedMe: "Yes, that was me", changedNotMe: "No, that wasn't me", otherPasskey: "Use another device or key",

  // Are the 12 words on the paper the right ones? On the wallet's own page, for as long as the wallet is there
  checkMine: "Check my 12 words", checkMineText: "This only tells you if they're right. It opens nothing, changes nothing and moves no money.", checkThem: "Check them",
  notChecked: "This browser hasn't checked all 12 of your words yet. A mistake on your paper would show only when you need it.",
  wordsRight: "Your 12 words are right", wordsRightText: "They open this wallet, also on another device. Put the paper back somewhere safe, away from this device.",
  wordsWrong: "These aren't this wallet's words",
  wordsLook: "Look for a word you misread, or two in the wrong order. If you started over while making a wallet, you may have another paper: try that one too.",
  wordsOther: "They're good words, but they open another BitCorn wallet:",
  wrongEmpty: "Don't put money in this wallet before you've found the right words. If you can't find them, make a new wallet from your node.",
  wrongMoney: "Nothing has changed and no money has moved. But if you lose this device, this paper won't get you back to the money in this wallet. If you can't find the right words, make a new wallet from your node soon, check its 12 words, and move all your money there.",
  /** Under the word that isn't one: a slip of the finger, or it stands on the paper like that. */
  paperWrong: "If that's what your paper says, the paper is wrong.",
  // Asked once, before a wallet that is there already is linked
  paperTitle: "Do you have this wallet's 12 words?",
  paper: "They're your way back to your money if you lose this device. If you started over while making a wallet, the paper you kept may be for another one.",
  paperWhere: (host: string) => `Check it before you put money in: open ${host} yourself, not through your node, and tap “Check my 12 words”. You can go on here first.`,

  // Linking
  linkTitle: "Last step: link your wallet to your BitCorn page",
  link: "Your BitCorn page will then show this wallet's money and payments. It can't move money without you. This costs nothing and moves no money. You sign one message with what is below and a one-time code.",
  linkNode: "Your node's ID", linkPage: "Your node's page", linkWallet: "Your wallet", linkButton: "Link my wallet",
  // Only when the node has another wallet linked already
  replaceLinkTitle: "Replace the wallet linked to your node?",
  replaceLink: "Your node has another wallet linked. If you go on, this new one takes its place: your node shows its payments, and people should pay you at the new address. The old wallet and the money in it stay as they are.",
  /** In the words of the title, on the same screen. */
  linkHere: "Your BitCorn page",
  replaceSign: "You sign one message with what is below and a one-time code. It costs nothing and moves no money.",
  linkedNow: "Linked now", linkNew: "The new one", replaceLinkButton: "Replace it",
  linkedTitle: "Signed", linked: "Your node is checking it now. You can close this window.",

  // Money
  gettingReady: "Getting your payment ready…",
  payTitle: "Approve this payment", sendTitle: "Move this money out?",
  leaves: "You pay", receives: "They get", fee: (rate: string) => `BitCorn's fee (${rate}%)`, to: "To",
  moves: "You move", noFee: "BitCorn's fee", none: "None",
  payFinal: "Payments can't be undone. It's paid in USDC, a digital dollar.",
  sendFinal: `It goes as USDC on ${BASE}. If the address is wrong, or that place doesn't take USDC there, nobody can get the money back. BitCorn covers the network fee.`,
  approve: "Approve", approveSend: "Move it", exactly: (amount: string) => `Exactly ${amount} USDC`, unlockHint: `Then unlock with ${UNLOCK}.`,
  sending: "Sending…", sendingText: "Keep this open. It takes a few seconds.",
  sendingLong: "This is taking longer than usual. It may still go through, so don't start it again. We'll tell you within 3 minutes.",
  // Asked for again, and nothing of it had left from this browser
  payNotGone: "This payment hasn't gone", sendNotGone: "This money hasn't moved", notGone: "Approve it now, or cancel it.", cancelIt: "Cancel it",
  collectNotGone: "The last try brought nothing over. You can go on here, or cancel.",
  /** Asked for before, and this browser doesn't know of that. */
  noMemory: "Your node asked for this once before, and this browser doesn't remember what came of it. If you approved it then, don't approve it again.",
  /** On an approve screen, when this browser can't put a record on the disk before it goes. */
  noDisk: "This browser can't save a lasting note of what you approve. If it crashes right after you tap, it may not remember that this went. Then find out whether it went before you approve it again.",
  /**
   * The same money, to the same address, left before: in the last three days, or with nobody to say how it ended. On the approve screen each time
   * (`doubled` in money.ts).
   */
  twice: {
    pay: (amount: string, on: string, went: boolean) => `You already paid ${amount} to this address${on}, ${went ? "and it went through. This pays it again." : "and we can't tell yet if it went. If it did, this pays it again."}`,
    send: (amount: string, on: string, went: boolean) => `You already moved ${amount} to this address${on}, ${went ? "and it went through. This moves it again." : "and we can't tell yet if it went. If it did, this moves it again."}`,
    collect: (amount: string, on: string, went: boolean) => `You already brought ${amount} over from this account${on}, ${went ? "and it arrived. This brings over more." : "and we can't tell yet if it arrived. If it did, this brings over more."}`,
  },
  on: (day: string, time: string) => ` on ${day} at ${time}`,
  /** The node's word, and said as that: this browser itself remembers no such payment. */
  nodeTwice: (amount: string, on: string, read: boolean) => (read ? `Your node says that you already paid ${amount} to this address${on}. If that was for the same thing, this pays it again.` : `Your node was told that you sent ${amount} to this address${on}. It hasn't seen it on the network yet. If that was for the same thing, this pays it again.`),
  payAgain: "Pay it again", sendAgain: "Move it again", bringMore: "Bring in more",
  sentTitle: "Sent", sent: (amount: string, name?: string) => `You sent ${amount}${name ? ` to ${name}` : ""}. The network has confirmed it.`,
  /** For a payment. What they got isn't said: the fee can have moved in the last seconds. */
  paid: (amount: string, name?: string) => `You paid ${name ? `${name} ` : ""}${amount}, BitCorn's fee included. The network has confirmed it.`,

  // Bringing money over from MetaMask
  bringTitle: "Bring your money over from MetaMask",
  bring: "Your USDC in MetaMask moves into this wallet. You sign once in MetaMask, then approve it here. It costs nothing.",
  bringButton: "Open MetaMask", bringHint: "MetaMask asks which account to use.",
  bringHow: "How much?", inMetaMask: (amount: string) => `MetaMask has ${amount}. All of it is filled in.`, fromAccount: "From your MetaMask account", intoWallet: "Into this wallet",
  metaMaskWaits: "MetaMask is waiting for you. Look for its window.",
  bringSign: "Sign in MetaMask", bringCheck: "In MetaMask, check that “to” is this wallet's address. The signature is good for half an hour, for this amount and this wallet only.",
  bringApprove: "Bring this money in?", comesIn: "Comes in", bringFinal: "It comes in as USDC. BitCorn covers the network fee.", bringYes: "Bring it in",
  broughtTitle: "It's in your wallet", brought: (amount: string) => `${amount} came over from MetaMask. The network has confirmed it.`,
  earlierIn: {
    sent: (amount: string) => `You brought ${amount} over from this address. It arrived.`,
    unsure: (amount: string) => `You were bringing ${amount} over from this address, and the network hasn't confirmed it yet. It may still arrive.`,
    reverted: (amount: string) => `You tried to bring ${amount} over from this address. The network turned it down, so it is still there.`,
    never_ran: (amount: string) => `You tried to bring ${amount} over from this address. The network never took it and can't any more, so it is still there.`,
  },

  // Whom it goes to: the name is the node's word, and what stands under the address is what this browser itself remembers
  nameFromNode: "This name is saved on your node. The money goes to this address:",
  sameAsBefore: "Same address as last time.",
  paidBefore: (as: string | null) => `You've sent money to this address before${as ? `, as “${as}”` : ""}.`,
  noNameThen: "You've sent money to this address before, but not under this name. Check that it's the right one.",
  otherName: (as: string, name: string) => `You've sent money to this address before, as “${as}”, not as “${name}”. Check that it's the right one.`,
  firstPay: "This browser doesn't remember paying this address. Call them and have them read it to you. Capitals don't matter.",
  firstSend: "This browser doesn't remember sending to this address. Check it against the one that place gives you.",
  movedTitle: (name: string) => `“${name}” has a different address now`,
  moved: "Someone may have changed it to steal your money. Ask them, by phone or in person, before you go on.",
  movedBefore: "Last time", movedNow: "Now", movedStop: "Stop, don't send", movedGoOn: "I checked it: use the new address",
  unsureTitle: "Not confirmed yet",
  lookingBack: "Checking your last payment…", earlierTitle: "Your last payment",
  /** A payment or a send that left before this page was opened. */
  earlier: {
    sent: (amount: string) => `You sent ${amount} to this address. It went through.`,
    unsure: (amount: string) => `You sent ${amount} to this address, and the network hasn't confirmed it yet. It may still go through, so don't send it again.`,
    reverted: (amount: string) => `You tried to send ${amount} to this address. The network turned it down, and no money left your wallet.`,
    never_ran: (amount: string) => `You tried to send ${amount} to this address. The network never took it and can't any more, so no money left your wallet.`,
  },
  /** On the wallet's own page, where nothing brings the answer by itself. */
  checkAgain: "Check again",
  noCapitals: "This address came without capital letters, so we can't spot a wrong letter in it. Have it read out to you before you send.",
  allCapitals: "This address came all in capital letters, so we can't spot a wrong letter in it. Have it read out to you before you send.",

  // On its own, with no node page
  homeTitle: "Your BitCorn wallet", homeIntro: "Open your wallet to see your money or move it out. To make a new wallet, start from your BitCorn node.",
  balance: "Your money", held: `Held as USDC, a digital dollar, on ${BASE}.`, address: "Your wallet's address", copy: "Copy the address", copied: "Copied",
  /** As on the app's Get paid. */
  onlyUsdc: `Whoever sends money here must send ${MAINNET_ON ? "USDC" : "test USDC"} on ${BASE}. With another coin or network, the money could be lost.`,
  sendOut: "Move money out", sendWhere: "To", sendHint: `The address starts with 0x. For a Coinbase account, use its USDC address on ${BASE}.`, amount: "How much?", all: "All of it", review: "Check it",
  sentHome: "Back to my wallet",
  lastSent: "Last sent from this browser", lastSentText: (amount: string, to: string) => `${amount} to ${to.slice(0, 6)}…${to.slice(-4)}`,
} as const;

interface Said {
  what: string;
  /** Did money leave? "aside": it is about no money at all. "no": nothing was sent. "not this": another payment went, this one didn't. "none": it may have gone, but it moves no money. "maybe": nobody can say yet. "returned": the network turned it down whole. "yes": it went. */
  sent: "aside" | "no" | "not this" | "none" | "maybe" | "returned" | "yes";
  next: string;
}
const no = (what: string, next = ""): Said => ({ what, sent: "no", next });
const aside = (what: string, next: string): Said => ({ what, sent: "aside", next });
/** For a payment, money moved out and money brought in alike. What the member must not do comes first. */
const inDoubt: Said = { what: "Don't send it again yet. The network hasn't answered, so we don't know if it went through.", sent: "maybe", next: "Open your wallet in this browser in a few minutes: it tells you what became of it." };
const later = "Try again in a few minutes.";
/** A device keeps the entry of a wallet that was never finished, and of a passkey that was turned off. */
const PICK_ANOTHER = "If your device listed more than one for BitCorn, try again and pick another one.";

export const FAILURES: Record<FailureCode, Said> = {
  // What BitCorn pays for
  members_only: no("BitCorn pays the network fee for its members, and your node couldn't show that your membership is active.", "Check your membership on your node, then start again from there. You can still send your money out from the wallet's own page."),
  membership_unchecked: no("BitCorn couldn't check your membership just now. That isn't about your membership or your money.", "Try again in a few minutes, from your node. If it keeps happening, call BitCorn."),
  not_linked_now: no("This wallet isn't the one linked to your node any more, so BitCorn doesn't pay for this.", "If you still want to send it, start a new one from your node."),
  ticket_ended: no("This was open for too long, or was tried too many times.", "Close it and start again from your node."),
  wallet_unknown: no("BitCorn doesn't know this wallet as one of yours, so it can't pay to get you back in.", "If it's linked to your node, start there with “Open my wallet”. If it isn't, call BitCorn."),
  limit_wallet: no("You've reached the number of payments BitCorn covers in a day.", "Try again tomorrow."),
  limit_new_wallets: no("You've reached the number of new wallets BitCorn covers.", "Try again tomorrow. If that doesn't help, call BitCorn."),
  limit_member: no("Too many requests were made with your membership.", "Try again in an hour."),
  limit_source: no("Too many requests came from this internet connection.", "Try again in an hour, or from another connection."),
  limit_total: no("BitCorn has reached the most it pays for.", "Try again in a few minutes. If that doesn't help, try again in a few hours, or call BitCorn."),
  network_busy: no("The network is unusually expensive right now, so BitCorn is waiting.", later),
  sponsor_off: no("BitCorn isn't paying network fees right now, so the wallet can't send.", "Try again later. Your money is safe in your wallet."),
  sponsor_refused: no("The service that pays the network fee turned this down.", "Try again. If it keeps happening, call BitCorn. Your money is safe in your wallet."),
  sponsor_down: no("The service that pays the network fee didn't answer.", later),
  would_fail: no("The network says this wouldn't go through.", "Check the amount and the address, then try again. If it keeps happening, call BitCorn."),
  not_allowed: no("BitCorn's server didn't recognise this request.", "Close this and start again from your node."),
  own_page_only: no("BitCorn's server didn't recognise this page.", "Close this and start again from your node."),
  bad_request: no("BitCorn's server didn't understand this request.", "Close this and start again from your node."),
  // The first three sentences of each are Ethan's, approved 2026-12-21 (R-100) for the app.
  recipient_listed: no("This recipient address is on a sanctions list and cannot receive settlements through Bitcorn. Contact support if you believe this is in error."),
  own_wallet_listed: no("This wallet address is on the US sanctions list, so it can't be used for settlements through Bitcorn. Contact support if you believe this is in error."),
  list_unavailable: no("We couldn't check this address against the US sanctions list.", later),
  send_unsure: inDoubt,

  // Passkeys
  no_passkeys_here: no("Your wallet can't open in this browser.", "Open the page in Safari or Chrome. A page inside another app, like Facebook or email, often can't."),
  passkey_cancelled: no("Your device didn't unlock the wallet. You may have cancelled, or it took too long.", "Try again."),
  /** The same answer from the browser, where a wallet is opened by whatever this device has: it can also have nothing. */
  passkey_not_opened: no("Your wallet didn't open.", "If you cancelled, try again. If you never opened it on this device or in this browser, use the device you set it up on. If that one is gone, tap “I lost my phone”."),
  passkey_no_check: no("That key didn't ask for a PIN, a face or a fingerprint.", "Set a PIN on it, or use another device."),
  passkey_same_device: aside("That device is already set up for this wallet.", "Pick a different device or a security key."),
  passkey_wrong_type: aside("This wallet can't be set up on this device.", "Use your phone or a security key instead."),
  passkey_unknown: no("What you used doesn't open this wallet.", `${PICK_ANOTHER} If not, use another device you set up, or your 12 words.`),
  wallet_unfinished: no("The network doesn't show a finished wallet for this device.", `${PICK_ANOTHER} If you finished making yours, the network may not be showing it right now: try again in a few minutes. If you stopped before it was ready, start again from your node and create a new one. Keep what your phone has saved for this one.`),
  /** One that is linked, or was used here before. Why it isn't shown nobody can say, and never that it was never finished. */
  wallet_not_shown: no("We can't see your wallet on the network right now, and that changes nothing in it.", later),
  wrong_wallet: no("That's another wallet, not the one linked to your node.", "Try again, and pick the other one on the list or use your other words."),
  recovery_missing: no("This wallet has no way back in, so it can't be linked or used for BitCorn payments.", "You can still send your money out: open the wallet's own page. Then create a new wallet from your node."),
  wrong_word: aside("Those don't match.", "Check your paper. If you started over, you got new words: tap “Show me the words again” and check all 12."),
  words_typo: aside("Those aren't 12 recovery words. One may be misspelled or missing.", "Check each word against your paper."),
  /** On a new phone nobody can tell a wrong paper from a network that is behind, so it says both, and the waiting first: whoever has the right paper must not go looking for another. */
  words_unknown: aside("The network doesn't show a wallet that these words open.", "Check the spelling and the order. If they match your paper, the network may not be showing your wallet right now: try again in a few minutes. If that doesn't help, this paper may be for another wallet."),
  keys_left: no("This device opens your wallet now, but a key you didn't just make was added to this wallet at the same time, and it still opens it.", "Tap Try again now to turn that one off too."),
  setup_failed: aside("We couldn't finish setting up your wallet.", "Try again. If it keeps happening, call BitCorn."),
  setup_unsure: { what: "The network hasn't answered yet, so the setup may still be on its way.", sent: "none", next: "Wait a minute, then try again. It picks up where it left off." },

  // Money
  not_an_address: no("That isn't a wallet address. It should start with 0x and have 42 characters.", "Copy it again from where you got it."),
  address_typo: no("One of the letters in that address is wrong.", "Copy it again from where you got it. Don't type it by hand."),
  cannot_receive: no("Money sent to that address would be lost or come straight back.", "Check who you're paying."),
  not_an_amount: no("That isn't an amount.", "Use numbers, like 1850 or 1850.50."),
  too_little_usdc: no("Your wallet doesn't hold that much money.", "Use a smaller amount, or add money first."),
  router_paused: no("BitCorn payments are paused right now.", "Try again later. You can still send USDC straight to an address."),
  over_payment_cap: no(`One payment through BitCorn can be ${limit(LIMITS.dollars.aPayment)} at most.`),
  over_member_day: no(`This would bring your payments through BitCorn to more than ${limit(LIMITS.dollars.aMemberADay)} in 24 hours.`, "Pay less now, or try again later."),
  over_daily_cap: no("BitCorn's payments have reached today's limit for everyone together.", "Try again later."),
  fee_changed: no("BitCorn's fee changed.", "Look at the new figures before you approve."),
  fee_unknown: no("We couldn't read BitCorn's fee, so we can't show you what you'd be agreeing to.", later),
  reverted: { what: "The network turned this payment down.", sent: "returned", next: "Check your balance, then try again." },
  never_ran: no("The network never took this payment, and it can't any more.", "You can try again."),
  unsure: inDoubt,
  already_sent: { what: "You already sent this payment.", sent: "yes", next: "There's nothing more to do." },
  withdrawn: no("This was already cancelled or stopped, here or in another window of your wallet.", "If you still want to send it, start again from your node."),
  not_noted: no("This browser couldn't save a note of this, so we stopped it before it went.", "Start it again."),
  no_reference: no("Your node didn't give this payment a reference, so nothing would stop it going twice.", "Start again from your node. If it keeps happening, call BitCorn."),
  reference_used: { what: "Your node gave this payment the reference of another one that already left your wallet.", sent: "not this", next: "Start again from your node. If it keeps happening, call BitCorn." },

  // MetaMask, when its USDC is brought over
  no_metamask: no("MetaMask isn't in this browser.", "Do this on the computer where you use MetaMask, or call BitCorn."),
  metamask_cancelled: no("MetaMask didn't go on. You may have said no there, or it is still waiting for an answer.", "Look at MetaMask, then try again."),
  metamask_network: no("MetaMask couldn't change to the network your USDC is on.", "Try again. If it keeps happening, call BitCorn."),
  metamask_empty: no("That MetaMask account holds no USDC on this network.", "Pick another account in MetaMask, then try again."),
  metamask_signature: no("MetaMask's signature isn't one that USDC takes. That happens with an account that isn't a plain MetaMask account.", "Call BitCorn."),

  // The rest
  link_refused: no("The message from your node isn't the one we expect, so there is nothing safe to sign.", "Start again from your node. If it keeps happening, call BitCorn."),
  link_expired: no("The message from your node is too old to sign.", "Start again from your node."),
  offline: no("We couldn't reach the network.", "Try again when you're back online."),
  wrong_network: no("This wallet is on the wrong network, so it won't open.", "Call BitCorn."),
  bug: no("Something went wrong in the wallet window.", "Close it and start again. If it keeps happening, call BitCorn."),
};

const SENT: Record<Said["sent"], string> = {
  aside: "",
  no: "Nothing was sent.",
  "not this": "Nothing was sent for this one.",
  none: "It moves no money.",
  maybe: "Your money may have been sent.",
  returned: "No money left your wallet.",
  yes: "It went through once.",
};
/** When another window has, or had, the same payment open: this one can only speak for itself. */
const NOT_FROM_HERE = "It wasn't sent from this window, but it was open in another one too.";
/** The page had asked for it before, and this browser doesn't know of that. */
const FIRST_UNKNOWN = "Nothing was sent this time. This browser doesn't remember the time before, so that one may have gone.";
/** `words_typo`, when what is wrong is known: then there is one word to look at and not twelve. */
function typoText(found: WordsFound): string {
  if ("count" in found) return `That's ${count(found.count, "word")}, and there should be 12. Check them against your paper.`;
  const { wrong } = found;
  const [first, ...rest] = wrong.map(({ place, word }) => `word ${place}, “${word}”`);
  if (wrong.length === 1) return `W${first.slice(1)}, isn't a recovery word. Check it against your paper.`;
  if (wrong.length > 3) return `${wrong.length} of these aren't recovery words. Check each word against your paper.`;
  return `W${[first, ...rest.slice(0, -1)].join(", ").slice(1)}, and ${rest.at(-1)}, aren't recovery words. Check them against your paper.`;
}
export const failureText = (code: FailureCode, but?: "elsewhere" | "forgotten", found?: WordsFound): string => {
  if (code === "words_typo" && found) return typoText(found);
  const { what, sent, next } = FAILURES[code];
  return [what, but && saysUnsent(code) ? (but === "elsewhere" ? NOT_FROM_HERE : FIRST_UNKNOWN) : SENT[sent], next].filter(Boolean).join(" ");
};
/** Does it say that no money left? */
export const saysUnsent = (code: FailureCode): boolean => FAILURES[code].sent === "no" || FAILURES[code].sent === "returned";
