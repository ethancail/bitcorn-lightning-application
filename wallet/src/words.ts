// Every sentence a member reads in the wallet window. Ethan approves these; nothing is
// worded anywhere else.
import type { FailureCode } from "./failure.ts";

const UNLOCK = "a PIN or password, your face or a fingerprint, your phone, or a security key";

export const T = {
  testBanner: "Test network. No real money.",
  asked: (page: string) => `Asked by your node's page at ${page}`,
  cancel: "Cancel", close: "Close", back: "Back to BitCorn", again: "Try again", next: "Next",
  working: "One moment…",

  // Opening
  checkingTitle: "Checking with your BitCorn page", checking: "We're making sure your BitCorn page sent you here. This takes a moment.",
  waitingTitle: "Waiting for your node", waiting: "Your BitCorn page should show up here in a moment.", openHere: "Open my wallet here instead",
  createTitle: "Create your BitCorn wallet",
  create1: `You'll unlock it with ${UNLOCK}. Your device asks you.`,
  create2: "It's free. Your key stays with you, so BitCorn can't open your wallet or move your money.",
  createHint: "Then you sign one message to link it to your node. The message holds your node's ID, your wallet's address, this page's address and a one-time code. Signing costs nothing and moves no money.",
  createButton: "Create my wallet", haveOne: "I already have one", lostPasskey: "I lost my passkey",
  openTitle: "Open your BitCorn wallet", openText: `Unlock it with ${UNLOCK}.`, openButton: "Open my wallet",
  useTitle: "Use this wallet?", useText: "Your node's page will see this wallet's address. This moves no money.", useButton: "Use this wallet", useOther: "Use a different wallet",

  // Recovery, set up first
  chooseTitle: "First, set up a way back in",
  choose: "If you lose this device, this is the only way to get your money back. BitCorn can't do it for you. Pick one:",
  chooseWords: "Write down 12 words", chooseWordsText: "On paper, kept somewhere safe and away from this device.",
  chooseDevice: "Use a second device", chooseDeviceText: "Another phone, tablet or a security key that you keep somewhere else.",
  chooseDeviceLimit: "If BitCorn ever closed, only the 12 words would still work.",
  wordsTitle: "Your recovery words",
  words1: "Write these 12 words on paper, in order. Anyone who has them can take your money, so don't photograph them or save them on a device.",
  words2: "BitCorn doesn't keep these words and can't replace them. Next we'll ask you for two of them, to check.",
  wordsDone: "I've written them down",
  checkTitle: "Check your words", checkWord: (n: number) => `Word ${n}`, showWords: "Show me the words again",
  passkeyTitle: "Now create your passkey", passkey: `This is what unlocks your wallet every day: ${UNLOCK}.`, passkeyButton: "Create my passkey",
  secondTitle: "Now your second device", second: "Your device will ask where to put the second passkey. Pick another phone or a security key, not this device.", secondButton: "Set up my second device",
  settingUp: "Setting up your wallet…", settingUpText: "This takes a few seconds. BitCorn pays for it.",
  readyTitle: "Your wallet is ready", readyWords: "Keep the paper with your 12 words safe. They work from now on, even if you lose this device.",
  readyDevice: "Keep your second device somewhere safe. It works from now on, even if you lose this one.",

  // Recovering
  recoverTitle: "Get back into your wallet", recover: "Use what you set up when you made the wallet.",
  recoverWords: "Use my 12 words", recoverDevice: "Use my other passkey",
  typeTitle: "Type your 12 words", type: "In order, with a space between them. Only ever type them on this page.",
  replaceTitle: "Create a new passkey",
  replaceAll: "It replaces every passkey this wallet had. None of the old ones will open it any more. Your money stays where it is.",
  replaceOthers: (stay: string) => `It replaces every other passkey on this wallet. After this, only ${stay} will open it. Your money stays where it is.`,
  stay: "the new one and the one you just used", stayWithWords: "the new one, the one you just used and your 12 words",
  replaceNone: "The one you just used is the only passkey on this wallet, so there is no other one to turn off. The new one is added to it. Your money stays where it is.",
  approveOldTitle: "Now approve it", approveOldButton: "Approve",
  approveOldOthers: "Use the passkey you still have. This turns on the new one and turns off every other passkey on this wallet. It moves no money.",
  approveOldNone: "Use the passkey you still have. This turns on the new one and turns none off. It moves no money.",
  recovering: "Turning on your new passkey…", recoveredTitle: "You're back in",
  recovered: (off: number) => `Your new passkey works. ${off === 0 ? "No old passkey was turned off." : off === 1 ? "1 old passkey was turned off and doesn't open this wallet any more." : `${off} old passkeys were turned off and don't open this wallet any more.`}`,
  keysLabel: "What opens this wallet",
  keys: (passkeys: number, words: boolean, other: number) => [
    `${passkeys} ${passkeys === 1 ? "passkey" : "passkeys"}`, words && "your 12 words", other > 0 && `${other} other ${other === 1 ? "key" : "keys"} that BitCorn didn't make`,
  ].filter(Boolean).join(" and "),
  keysHint: "Is that more than you set up? Tap “I lost my passkey” below. It turns off every passkey but the new one and the one you use there.",

  // Linking
  linkTitle: "Link this wallet to your node?", link: "You sign one message. It costs nothing and moves no money.",
  linkNode: "Your node's ID", linkPage: "Your node's page", linkWallet: "Your wallet", linkButton: "Link my wallet",
  linkedTitle: "Signed", linked: "Your node is checking it now. You can close this window.",

  // Money
  gettingReady: "Getting your payment ready…",
  payTitle: "Approve this payment", sendTitle: "Send this USDC?",
  leaves: "Leaves your wallet", receives: "They receive", fee: (rate: string) => `BitCorn's fee, ${rate}%`, to: "To",
  payFinal: "Payments can't be undone. BitCorn pays the network fee.",
  sendFinal: "Check the address. If it's wrong, nobody can get the money back. BitCorn takes no fee on this and pays the network fee.",
  approve: "Approve", approveSend: "Send", unlockHint: `Then unlock with ${UNLOCK}.`,
  sending: "Sending…", sendingText: "Keep this open. It takes a few seconds.",
  sentTitle: "Sent", sent: (amount: string) => `You sent ${amount} USDC. The network has confirmed it.`,
  unsureTitle: "Not confirmed yet",
  newFigures: "Show me the new figures", showAgain: "Show it again",

  // On its own, with no node page
  homeTitle: "Your BitCorn wallet", homeIntro: "Open your wallet to see your balance or send your money out. To make a new wallet, start from your BitCorn node.",
  balance: "Balance", address: "Your wallet's address", copy: "Copy the address", copied: "Copied",
  sendOut: "Send USDC", sendWhere: "To", sendHint: "The address starts with 0x. If it's an exchange or Coinbase account, use its USDC address on Base.", amount: "Amount in USDC", all: "All of it", review: "Check it",
  sentHome: "Back to my wallet",
} as const;

interface Said {
  what: string;
  /** Did money leave? "no": nothing was sent. "none": it may have gone, but it moves no money. "maybe": nobody can say yet. "returned": the network turned it down whole. "yes": it went. */
  sent: "no" | "none" | "maybe" | "returned" | "yes";
  next: string;
}
const no = (what: string, next = ""): Said => ({ what, sent: "no", next });
const later = "Try again in a few minutes.";

export const FAILURES: Record<FailureCode, Said> = {
  // What BitCorn pays for
  limit_wallet: no("This wallet has reached the number of payments BitCorn covers in a day.", "Try again tomorrow."),
  limit_new_wallets: no("Too many new wallets were made from this internet connection today.", "Try again tomorrow, or from another connection."),
  limit_source: no("Too many requests came from this internet connection today.", "Try again tomorrow, or from another connection."),
  limit_total: no("BitCorn has reached the most it pays for in a day.", "Try again in a few hours. If it can't wait, call BitCorn."),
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
  send_unsure: { what: "The network didn't answer, so we don't know yet if this went through.", sent: "maybe", next: "Don't pay again until you've checked your payments in the BitCorn app." },

  // Passkeys
  no_passkeys_here: no("This browser can't use passkeys here.", "Open the page in Safari or Chrome. A page inside another app, like Facebook or email, often can't."),
  passkey_cancelled: no("Your device didn't unlock the wallet. You may have cancelled, or it took too long.", "Try again."),
  passkey_no_check: no("That key didn't ask for a PIN, a face or a fingerprint.", "Set a PIN on it, or use another device."),
  passkey_same_device: no("That device already has a passkey for this wallet.", "Pick a different device or a security key."),
  passkey_wrong_type: no("This device can't make the kind of passkey this wallet needs.", "Use your phone or a security key instead."),
  passkey_unknown: no("That passkey doesn't open this wallet.", "Pick another passkey, or use your 12 words."),
  wallet_unfinished: no("This wallet was never finished, so it holds no money.", "Start again from your node and create a new one. You can delete the old passkey."),
  wrong_wallet: no("That opens a different wallet from the one linked to your node.", "Try the other passkey or the other words."),
  recovery_missing: no("This wallet has no way back in set up, so it can't be used for money yet.", "Start again from your node and create a new wallet."),
  wrong_word: no("Those don't match the words you were shown.", "Check your paper and try again."),
  words_typo: no("Those aren't 12 recovery words. One may be misspelled or missing.", "Check each word against your paper."),
  words_unknown: no("These words don't open a BitCorn wallet.", "Check the spelling and the order."),
  keys_left: no("Your new passkey works, but a key you didn't just make was added to this wallet at the same time, and it still opens it.", "Tap Try again now to turn that one off too."),
  setup_failed: no("The network turned down the setup.", "Try again. If it keeps happening, call BitCorn."),
  setup_unsure: { what: "The network hasn't answered yet, so the setup may still be on its way.", sent: "none", next: "Wait a minute, then try again. It picks up where it left off." },

  // Money
  not_an_address: no("That isn't a wallet address. It should start with 0x and have 42 characters.", "Copy it again from where you got it."),
  address_typo: no("One of the letters in that address is wrong.", "Copy it again from where you got it. Don't type it by hand."),
  cannot_receive: no("Money sent to that address would be lost or come straight back.", "Check who you're paying."),
  not_an_amount: no("That isn't an amount.", "Use numbers, like 1850 or 1850.50."),
  too_little_usdc: no("Your wallet doesn't hold that much USDC.", "Use a smaller amount, or add USDC first."),
  router_paused: no("BitCorn payments are paused right now.", "Try again later. You can still send USDC straight to an address."),
  over_payment_cap: no("This is more than one BitCorn payment can be.", "Split it into smaller payments."),
  over_daily_cap: no("BitCorn's payments have reached today's limit for everyone together.", "Try again tomorrow."),
  fee_changed: no("BitCorn's fee changed while this was open.", "Look at the new figures before you approve."),
  fee_unknown: no("We couldn't read BitCorn's fee, so we can't show you what you'd be agreeing to.", later),
  open_too_long: no("This was open for a while, so the figures may be out of date.", "Look at them again before you approve."),
  reverted: { what: "The network turned this payment down.", sent: "returned", next: "Check your balance, then try again." },
  never_ran: no("The network never took this payment, and it can't any more.", "You can try again."),
  unsure: { what: "The network hasn't answered yet, so we don't know if this went through.", sent: "maybe", next: "Don't pay again until you've checked your payments in the BitCorn app." },
  already_sent: { what: "You already sent this payment.", sent: "yes", next: "There's nothing more to do." },
  already_unsure: { what: "You already approved this payment, and the network hasn't confirmed it yet.", sent: "maybe", next: "Don't pay again until you've checked your payments in the BitCorn app." },

  // The rest
  link_refused: no("The message from your node isn't the one we expect, so there is nothing safe to sign.", "Start again from your node. If it keeps happening, call BitCorn."),
  link_expired: no("The message from your node is too old to sign.", "Start again from your node."),
  page_silent: no("Your BitCorn page hasn't answered, so we can't tell what it asked for.", "Check that your node is on and you're on its network, then try again."),
  page_unknown: no("Your BitCorn page didn't confirm that it sent you here.", "Go back to your BitCorn page and start again."),
  offline: no("We couldn't reach the network.", "Check your internet connection and try again."),
  wrong_network: no("This wallet is on the wrong network, so it won't open.", "Call BitCorn."),
  bug: no("Something went wrong in the wallet window.", "Close it and start again. If it keeps happening, call BitCorn."),
};

const SENT: Record<Said["sent"], string> = {
  no: "Nothing was sent.",
  none: "It moves no money.",
  maybe: "Your money may have been sent.",
  returned: "No money left your wallet.",
  yes: "It went through once.",
};
export const failureText = (code: FailureCode): string => {
  const { what, sent, next } = FAILURES[code];
  return [what, SENT[sent], next].filter(Boolean).join(" ");
};
