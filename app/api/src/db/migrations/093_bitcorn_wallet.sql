-- The BitCorn wallet in the app (wallet/README.md, "The contract with the app").
--
-- member_base_wallet.kind: which wallet the linked address is, so that a second
--   browser knows how to ask it for a payment. 'other' is MetaMask, and every
--   wallet linked before this.
ALTER TABLE member_base_wallet ADD COLUMN kind TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('bitcorn', 'other'));

-- Payments this node's member asked a wallet for, by the random reference each
-- one goes out with (trade_ref). It holds what the chain doesn't: the member's own
-- note, and that a payment may have left before anyone can see it there.
--
-- state: 'maybe'     asked for; nobody has said how it ended. Never "not paid".
--        'sent'      the wallet, or the chain, says it went, in tx_hash.
--        'not_sent'  the wallet said for certain that nothing went.
--        'dismissed' the member took it off their list.
--        'noted'     MetaMask's: only the note is kept here, the browser follows the rest.
CREATE TABLE stablecoin_payment (
    trade_ref         TEXT PRIMARY KEY CHECK (trade_ref LIKE '0x%' AND length(trade_ref) = 66),
    wallet_address    TEXT NOT NULL,
    recipient_address TEXT NOT NULL,
    amount_units      TEXT NOT NULL,
    note              TEXT,
    asked_at          INTEGER NOT NULL,
    state             TEXT NOT NULL CHECK (state IN ('maybe', 'sent', 'not_sent', 'dismissed', 'noted')),
    tx_hash           TEXT
);
