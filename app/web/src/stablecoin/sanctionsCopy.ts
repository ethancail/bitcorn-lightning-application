// The three sanctions refusals, word for word as Ethan approved them
// (2026-12-21, R-100: spec §8.5's text plus "Nothing was sent."). They stand
// alone: none adds the "your wallet can still interact with the contract
// directly" hint the offline banner carries.
//
// "Contact support" becomes a link where they are shown (SupportText.tsx).

export const RECIPIENT_LISTED =
  "This recipient address is on a sanctions list and cannot receive settlements through Bitcorn. " +
  "Contact support if you believe this is in error. Nothing was sent.";

export const OWN_WALLET_LISTED =
  "This wallet address is on the US sanctions list, so it can't be used for settlements through " +
  "Bitcorn. Contact support if you believe this is in error.";

export const LIST_UNAVAILABLE =
  "We couldn't check this address against the US sanctions list, so nothing was sent. " +
  "Try again in a few minutes.";
