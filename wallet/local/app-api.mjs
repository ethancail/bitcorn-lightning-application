// One member's node for checks/app.ts: the app's real API (app/api), with a throwaway database, no Lightning node behind it, and
// what its background loops would have put there written in by hand. Run by app/api's own tsx. Told what to do by its parent.
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
const api = (file) => import(pathToFileURL(path.join(process.cwd(), "src", file)).href).then((m) => m.default ?? m);
const quiet = console.log;
console.log = () => {};
const { handleRequest } = await api("index.ts");
const { runMigrations } = await api("db/migrate.ts");
runMigrations();
console.log = quiet;
const { db } = await api("db/index.ts");
const store = await api("base/store.ts");
const { storeSanctionsList } = await api("stablecoin/sanctions.ts");

const orders = {
  setUp({ pubkey, role = "node" }) {
    db.prepare("INSERT OR REPLACE INTO lnd_node_info (id, pubkey, alias, network, node_role, updated_at) VALUES (1, ?, 'check', 'regtest', ?, ?)").run(pubkey, role, Date.now());
    storeSanctionsList({ addresses: [`0x${"de".repeat(20)}`], publishDate: "12/18/2026" }, Date.now());
  },
  /** A wallet as linked before, by MetaMask. */
  link: ({ pubkey, wallet }) => store.upsertMemberBaseWallet(pubkey, wallet, Date.now()),
  /** What tokenRefresh.ts keeps after asking the treasury. */
  token({ pubkey, jwt, scope }) {
    db.prepare("INSERT OR REPLACE INTO subscription_local_token (id, member_pubkey, jwt, scope, issued_at, expires_at, fetched_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?)")
      .run(pubkey, jwt, scope, Date.now(), Date.now() + 86_400_000, Date.now(), Date.now());
  },
  /** What a run of base/sync.ts reads through the Worker. That loop doesn't run here, so nothing asked of this API starts one. */
  sync({ router, feeBps, block, balances, events }) {
    const now = Date.now();
    store.upsertContractState({ settlementRouterAddress: router, currentFeeBps: feeBps, isPaused: false, feeRecipientAddress: router, asOfBlockNumber: block, asOfAt: now });
    for (const [wallet, units] of balances) store.upsertUsdcBalance(wallet, BigInt(units), block, now);
    for (const e of events) store.upsertSettlementEvent({ ...e, amountUnits: BigInt(e.amountUnits), feeUnits: BigInt(e.feeUnits), settledAt: now, discoveredAt: now });
    store.recordSyncAttempt(now);
    store.recordSyncSuccess(block, now);
  },
  /** Its second reading of every block has come as far as this one, so the list is whole up to there. 0: it hasn't begun. */
  whole: ({ router, block }) => void db.prepare("UPDATE base_sync_cursor SET complete_to_block = ?, chain_id = ?, router_address = lower(?) WHERE id = 1").run(block, Number(process.env.BASE_CHAIN_ID), router),
  rows: ({ sql }) => db.prepare(sql).all(),
};
process.on("message", ({ id, order, ...rest }) => {
  try { process.send({ id, result: orders[order](rest) }); } catch (err) { process.send({ id, error: String(err) }); }
});
const server = http.createServer(handleRequest);
server.listen(Number(process.env.PORT), "127.0.0.1", () => process.send({ id: 0 }));
