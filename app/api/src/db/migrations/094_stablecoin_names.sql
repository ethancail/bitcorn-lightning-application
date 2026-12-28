-- Names the member gives to addresses they pay, are paid by, or move money to
-- (stablecoin/payeeNames.ts). A table of its own, not contacts: a contact is a
-- Lightning node, by its public key, and is matched with peers. Somebody paid in
-- USDC may have no node, and a Coinbase account is nobody's node at all.
--
-- One address has one name, and one name one address: name_key is the name with
-- capitals, signs and look-alike letters left out (stablecoin/names.ts), so that
-- two names in the list can't be taken for each other.
--
-- place: 1 for the member's own account elsewhere, offered when they move money
--   out; 0 for somebody they pay.
-- chain_id: an address belongs to the network it was named on.
CREATE TABLE stablecoin_name (
    chain_id INTEGER NOT NULL,
    address  TEXT NOT NULL CHECK (address LIKE '0x%' AND length(address) = 42 AND address = lower(address)),
    name     TEXT NOT NULL,
    name_key TEXT NOT NULL,
    place    INTEGER NOT NULL DEFAULT 0 CHECK (place IN (0, 1)),
    saved_at INTEGER NOT NULL,
    PRIMARY KEY (chain_id, address),
    UNIQUE (chain_id, name_key)
);
