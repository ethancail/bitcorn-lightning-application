-- Migration 108: membership payments the treasury still looks for in the chain
--
-- A payment is counted at its first confirmation, and a reorganisation of the chain
-- can drop it again. Until it has 6 confirmations the scan looks for it at each new
-- block (subscription/paymentInChain.ts). A row leaves once the payment is that deep,
-- or once the membership time it gave has passed. On the treasury only. Payments
-- counted before this version have no row and are not looked for.
CREATE TABLE subscription_payment_in_chain (
  txid             TEXT    NOT NULL,
  vout             INTEGER NOT NULL,
  block_height     INTEGER NOT NULL, -- the block it was last seen in
  looked_at_height INTEGER NOT NULL, -- LND's block height at the last look
  misses           INTEGER NOT NULL DEFAULT 0, -- looks in a row that didn't find it
  PRIMARY KEY (txid, vout)
);
