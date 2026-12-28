-- The BitCorn wallet in the app (wallet/README.md, "The contract with the app").
--
-- member_base_wallet.kind: which wallet the linked address is, so that a second
--   browser knows how to ask it for a payment. 'other' is MetaMask, and every
--   wallet linked before this.
ALTER TABLE member_base_wallet ADD COLUMN kind TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('bitcorn', 'other'));

-- member_base_wallet.chain_id: the network the wallet was linked on. A BitCorn
--   wallet made on the test network may not exist, and may be out of reach for
--   good, on the main one. So one from another network than this node's counts as
--   not linked. NULL: not known, it was linked before this, or while the BitCorn
--   wallet was off. Those count as linked, as before.
ALTER TABLE member_base_wallet ADD COLUMN chain_id INTEGER;

-- Payments this node's member asked a wallet for, by the random reference each
-- one goes out with (trade_ref). It holds what the chain doesn't: the member's own
-- note, and that a payment may have left before anyone can see it there.
--
-- state: 'maybe'     asked for; nobody has said how it ended. Never "not paid".
--        'sent'      somebody says it went, in tx_hash, at told_at. Shown as
--                    'maybe' again when the indexer is well past that and
--                    hasn't seen it.
--        'not_sent'  every request for it is over, and nothing went.
--        'dismissed' the member took it off their list.
--        'noted'     MetaMask's: only the note is kept here, the browser follows the rest.
--
-- asked_at: the FIRST time it was asked for. The chain is searched from there.
-- attempt:  the last request to the wallet for it. Only that one's "no" counts:
--           an earlier one's can arrive after the payment was asked for again.
CREATE TABLE stablecoin_payment (
    trade_ref         TEXT PRIMARY KEY CHECK (trade_ref LIKE '0x%' AND length(trade_ref) = 66),
    chain_id          INTEGER NOT NULL,
    wallet_address    TEXT NOT NULL,
    recipient_address TEXT NOT NULL,
    amount_units      TEXT NOT NULL,
    note              TEXT,
    asked_at          INTEGER NOT NULL,
    state             TEXT NOT NULL CHECK (state IN ('maybe', 'sent', 'not_sent', 'dismissed', 'noted')),
    attempt           TEXT,
    tx_hash           TEXT,
    told_at           INTEGER
);
