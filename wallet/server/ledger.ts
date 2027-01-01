// The book of what BitCorn has agreed to pay for. One Durable Object for everyone: it
// answers one request at a time and each method here runs start to finish without
// waiting on anything, so two requests at once can't both take the last place.
//
// With a ticket we know which member is asking, and count it to them. Without one, asking proves nothing: anyone can name
// anyone's wallet. So there nothing lets a stranger use up a wallet's day. The network runs at most one operation per wallet
// and nonce, and only one the wallet's own key signed. A place is therefore held per wallet and nonce,
// and a day is counted in operations that ran, or that we handed on to be sent, with the wallet's own signature (relay.ts looks at it first).
//
// All of one member's wallets share a day without a ticket. But a wallet can be counted to a member and not be theirs: whoever
// once held a ticket of theirs made it. So every wallet also has a little room of its own, which no other wallet can use up.
//
// Nor is a place kept for someone who only asked. Coinbase's yes ends after two minutes.
// Once it has, by the network's own clock, and the network's record doesn't hold that operation, it can never run,
// whoever has it: the place is given back. The book does that by itself, on a timer (alarm),
// whoever asks next or doesn't, and whatever else is in the book. Every place that isn't settled has a time to be looked at.
import { DurableObject } from "cloudflare:workers";
import { DAY_MS, DOLLAR, LIMITS, type Pot, type Purpose } from "./limits.ts";
import { whatRan, type Place } from "./record.ts";
import { baseNode, type Chain } from "./upstream.ts";

/** One internet connection, and the two blocks of addresses around it. */
export type Source = [string, string, string];
/** Who it is counted to: the member whose ticket it came with, or, without one, where it came from. */
export type By = { member: string } | { source: Source };
/** `nonce` is the wallet's next one, as the chain says, and `block` its newest block. `time`: when the chain said so, in seconds by its own clock. Left out, nothing is known to have ended. */
export interface Claim { wallet: string; nonce: number; purpose: Purpose; by: By; gwei: number; block?: string; time?: number; /** What it pays somebody, in millionths of a dollar. 0: it is no payment. */ pays?: number }
/** `id`: of this one question to Coinbase about the place, for `agreed` or `release`. */
export type Claimed = { id: string } | { refused: "limit_wallet" | "limit_new_wallets" | "limit_source" | "limit_member" | "limit_total" | "over_payment_cap" | "over_member_day" | "over_daily_cap" };
/** An operation we agreed to. `block` and `until` (in seconds) are as in protocol.ts. */
export interface Agreed { hash: string; block: string; until: number }

/** This wallet, and every other of the member it was first paid for. */
const THEIRS = "SELECT address FROM wallet WHERE member = (SELECT member FROM wallet WHERE address = ?2)";
/** Which pot a place is in. What a member's ticket pays for never shares one with what anybody can ask for, but for new wallets, which take a ticket. */
const POTS: Record<Pot, string> = {
  create: "purpose = 'create'", member: "purpose IN ('move', 'recover') AND member IS NOT NULL", recover: "purpose = 'recover' AND member IS NULL", out: "purpose = 'out'",
};
const potOf = (purpose: Purpose, member: string | null): Pot => (purpose === "create" || purpose === "out" ? purpose : member ? "member" : "recover");
const COLUMNS = ["source0", "source1", "source2"] as const;
/** Clocks differ a little, and a node can be a little behind. */
const MARGIN_SECONDS = 60;
const HOUR_MS = 60 * 60 * 1000;
const hourOf = (now: number) => now - (now % HOUR_MS);
/** Places looked at in one go. Each takes at most 3 calls to the Base node: 36, and Cloudflare's free plan allows 50. */
const AT_ONCE = 12;
const CALLS_EACH = 3;
const RETRY_SECONDS = 60;
/**
 * A question to Coinbase whose answer we haven't heard is kept as a yes with this name and this long an end: five times as long as
 * a real one lasts. After that the timer looks at the place like at any other.
 */
const UNHEARD = "unheard ";
const UNHEARD_SECONDS = 600;
const seconds = () => Math.floor(Date.now() / 1000);

/** A place that is due. */
interface Due extends Place { at: number; again: 0 | 1 }

export class Ledger extends DurableObject {
  private readonly chain: Chain;
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.chain = baseNode(env as { RPC_URL?: string });
    // claim: a place. `look`: when to see what became of it, in seconds, or 0: it is settled. `ran`: something ran at its nonce.
    // `searched`: the blocks before this one hold nothing. `again`: a look before didn't settle it. `ends`: as in record.ts.
    // agreed: Coinbase's yeses for a place. The same operation can be agreed for two places, as a member's and without a ticket. `until`: when it ends.
    // `sends`: how often it was handed on. `away`: how many of those may have got through. `pays`: as in Claim, and `member`: with whose ticket it was asked. Of all that was agreed to
    // at one place only one can run, so the place counts as the largest of them, and once something ran, and the others' yes has ended, as that alone (settle).
    // wallet: every wallet a member's ticket has paid something for, and the first such member. One that a ticket was to make is in it once
    // the network's record shows that our operation made it.
    // ticket: for `wallet`; or, with none, for making one, and then `making` is the one it asked to make. Whether it did is for `wallet` to say. `page`: the first of the
    // wallet's pages that came with it.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS claim (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, wallet TEXT NOT NULL, nonce INTEGER NOT NULL,
        purpose TEXT NOT NULL, member TEXT, source0 TEXT, source1 TEXT, source2 TEXT, gwei INTEGER NOT NULL, ran INTEGER NOT NULL DEFAULT 0,
        look INTEGER NOT NULL DEFAULT 0, searched INTEGER NOT NULL DEFAULT 0, again INTEGER NOT NULL DEFAULT 0, ends INTEGER NOT NULL DEFAULT 0, UNIQUE (wallet, nonce, purpose));
      CREATE INDEX IF NOT EXISTS claim_open ON claim (look) WHERE look > 0;
      CREATE TABLE IF NOT EXISTS agreed (hash TEXT NOT NULL, claim INTEGER NOT NULL, block INTEGER NOT NULL, until INTEGER NOT NULL,
        sends INTEGER NOT NULL DEFAULT 0, away INTEGER NOT NULL DEFAULT 0, pays INTEGER NOT NULL DEFAULT 0, member TEXT, PRIMARY KEY (hash, claim));
      CREATE INDEX IF NOT EXISTS agreed_claim ON agreed (claim);
      CREATE TABLE IF NOT EXISTS used (hour INTEGER NOT NULL, what TEXT NOT NULL, who TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (hour, what, who));
      CREATE TABLE IF NOT EXISTS wallet (address TEXT PRIMARY KEY, first_claim INTEGER NOT NULL, member TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, member TEXT NOT NULL, wallet TEXT, making TEXT, until INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0, page TEXT);
    `);
  }

  private number(query: string, ...args: (string | number)[]): number {
    return Number(this.ctx.storage.sql.exec<{ n: number }>(`SELECT ${query}`, ...args).one().n);
  }

  /** Forget what no longer counts: what was used in another hour, internet addresses among it. */
  private forgetHours(now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM used WHERE hour < ?", hourOf(now));
  }
  /** And places after a day. This reads the whole book, and Cloudflare counts what is read (SECURITY.md, "Cloudflare's plan"): only where places are counted or looked at. */
  private forgetPlaces(now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM claim WHERE at <= ?", now - DAY_MS);
    this.ctx.storage.sql.exec("DELETE FROM agreed WHERE claim NOT IN (SELECT id FROM claim)");
  }

  /** What `who` has used this hour. With the hour named it is one row that is read, and not all of them. */
  private used(what: string, who: string): number {
    return this.number("COALESCE(SUM(n), 0) AS n FROM used WHERE hour = ? AND what = ? AND who = ?", hourOf(Date.now()), what, who);
  }

  /** Count `n` of something this hour for everyone in `whom`, before it is done. False: that would be too many for one of them, so it may not be, and nothing is counted. */
  use(what: string, n: number, whom: [who: string, most: number][]): boolean {
    const now = Date.now();
    this.forgetHours(now);
    if (whom.some(([who, most]) => this.used(what, who) + n > most)) return false;
    for (const [who] of whom) this.ctx.storage.sql.exec("INSERT INTO used (hour, what, who, n) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET n = n + excluded.n", hourOf(now), what, who, n);
    return true;
  }

  private counted = { hour: 0, n: new Map<string, number>() };
  /**
   * The same for questions that cost BitCorn next to nothing, and that anybody can ask: counted in memory, because on Cloudflare's free plan a row for each of them uses up the
   * rows that payments are written with. Only every fiftieth part of the limit is written down. This object is put away after ten seconds in which nobody asks it anything, and then
   * no more than that part is forgotten.
   */
  count(what: string, n: number, whom: [who: string, most: number][]): boolean {
    const now = Date.now();
    if (this.counted.hour !== hourOf(now)) {
      this.forgetHours(now);
      this.counted = { hour: hourOf(now), n: new Map() };
    }
    const all = whom.map(([who, most]) => { const key = `${what} ${who}`; return { who, most, key, was: this.counted.n.get(key) ?? this.used(what, who) }; });
    if (all.some(({ most, was }) => was + n > most)) return false;
    for (const { who, most, key, was } of all) {
      this.counted.n.set(key, was + n);
      const part = Math.ceil(most / 50);
      if (Math.floor((was + n) / part) > Math.floor(was / part)) {
        this.ctx.storage.sql.exec("INSERT INTO used (hour, what, who, n) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET n = excluded.n", this.counted.hour, what, who, was + n);
      }
    }
    return true;
  }

  // ── Members ────────────────────────────────────────────────────────────
  /** A ticket for this member: for the wallet their node has linked, or with null for making a new one. Null: too many this hour. */
  ticket(member: string, wallet: string | null): { ticket: string; until: number } | null {
    if (!this.use("tickets", 1, [[member, LIMITS.perMember.tickets]])) return null;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
    const until = seconds() + LIMITS.ticket.minutes * 60;
    this.ctx.storage.sql.exec("DELETE FROM ticket WHERE until <= ?", seconds());
    this.ctx.storage.sql.exec("INSERT INTO ticket (id, member, wallet, until) VALUES (?, ?, ?, ?)", id, member, wallet, until);
    return { ticket: id, until };
  }
  /**
   * Was this ticket used by another page of the wallet before this one? The first that comes with it is noted. null: it has ended and is forgotten, so nobody can tell. Asked
   * whether or not the ticket still pays for anything.
   */
  usedElsewhere(id: string, page: string): boolean | null {
    const sql = this.ctx.storage.sql;
    const t = sql.exec<{ page: string | null }>("SELECT page FROM ticket WHERE id = ?", id).toArray()[0];
    if (!t) return null;
    if (t.page === null) sql.exec("UPDATE ticket SET page = ? WHERE id = ?", page, id);
    return t.page !== null && t.page !== page;
  }
  /**
   * Whose ticket this is and what it pays for here, when it covers this. It counts as a use.
   * One for the linked wallet covers whatever that wallet does. One for a new wallet covers making one, and getting back into a wallet that is
   * known as this member's. For the one it made that is finishing it, and counts as part of making it. Asking to make a wallet proves nothing:
   * it can be there already, somebody else's. Never any other wallet.
   */
  redeem(id: string, wallet: string, wants: Purpose): { member: string; purpose: Purpose } | null {
    const sql = this.ctx.storage.sql;
    const t = sql.exec<{ member: string; wallet: string | null; making: string | null }>("SELECT member, wallet, making FROM ticket WHERE id = ? AND uses < ? AND until > ?", id, LIMITS.ticket.uses, seconds()).toArray()[0];
    if (!t) return null;
    let purpose = wants;
    let { making } = t;
    if (t.wallet !== null) {
      if (t.wallet !== wallet) return null;
    } else if (wants === "create") {
      if (making !== null && making !== wallet) return null;
      making = wallet;
    } else if (wants !== "recover" || !this.number("COUNT(*) AS n FROM wallet WHERE address = ? AND member = ?", wallet, t.member)) return null;
    else if (making === wallet) purpose = "create";
    sql.exec("UPDATE ticket SET uses = uses + 1, making = ? WHERE id = ?", making, id);
    return { member: t.member, purpose };
  }
  /** Did a member's ticket ever pay for something on this wallet? */
  knows(wallet: string): boolean {
    return this.number("COUNT(*) AS n FROM wallet WHERE address = ?", wallet) > 0;
  }

  /**
   * For the operator: the wallets we remember as this member's, without `off`, which is taken off first. `took`: it was there. One that we agreed to make in the last day keeps its
   * place among the 20 until that day is over. One taken off is remembered again as soon as a ticket of the member's pays for something on it. Until then BitCorn pays nothing for it without a ticket.
   */
  walletsOf(member: string, off?: string): { wallets: string[]; took: boolean } {
    const sql = this.ctx.storage.sql;
    const took = off !== undefined && sql.exec("DELETE FROM wallet WHERE address = ? AND member = ? RETURNING address", off, member).toArray().length > 0;
    return { wallets: sql.exec<{ address: string }>("SELECT address FROM wallet WHERE member = ? ORDER BY first_claim", member).toArray().map((w) => w.address), took };
  }

  /** The wallets of this member's that we remember, and those we have agreed to make, but for this one. */
  private walletsBut(member: string, wallet: string): number {
    return this.number("COUNT(*) AS n FROM (SELECT address FROM wallet WHERE member = ?1 UNION SELECT wallet FROM claim WHERE member = ?1 AND purpose = 'create') WHERE address <> ?2", member, wallet);
  }

  /**
   * Without a ticket: is there room for this place in its wallet's own day, or in the one all of its member's wallets share?
   * Counted are operations that ran, and those we handed on that may still run. Only a wallet's own key can sign either. An ask alone never
   * counts, not even one at a nonce that has been used since: what ran there can be something else, and as long as the network's record doesn't show it nobody knows.
   */
  private hasRoom(purpose: "recover" | "out", wallet: string, id: number): boolean {
    const used = (whose: string) => this.number(`COUNT(*) AS n FROM claim c WHERE purpose = ?1 AND gwei > 0 AND id <> ?3 AND ${whose}
      AND (ran = 1 OR EXISTS (SELECT 1 FROM agreed a WHERE a.claim = c.id AND a.away > 0))`, purpose, wallet, id);
    const { perWallet, perMember } = LIMITS.withoutTicket;
    return used("wallet = ?2") < perWallet.aDay[purpose] || used(`wallet IN (${THEIRS})`) < perMember.aDay[purpose];
  }

  /** What this member's ticket can't pay for today any more. */
  private memberIsOver(member: string, { purpose, wallet }: Claim, mine: number): boolean {
    if (purpose !== "create") return this.number("COUNT(*) AS n FROM claim WHERE member = ? AND purpose = ? AND gwei > 0 AND id <> ?", member, purpose, mine) >= LIMITS.perMember.aDay[purpose];
    // Finishing a wallet is part of making it: the day is counted in wallets, and each has a few tries.
    return this.number("COUNT(DISTINCT wallet) AS n FROM claim WHERE member = ? AND purpose = 'create' AND gwei > 0 AND wallet <> ?", member, wallet) >= LIMITS.perMember.aDay.create
      || this.number("COUNT(*) AS n FROM claim WHERE wallet = ? AND purpose = 'create' AND gwei > 0 AND id <> ?", wallet, mine) >= LIMITS.perMember.triesPerWallet
      || (!this.knows(wallet) && this.walletsBut(member, wallet) >= LIMITS.perMember.wallets);
  }

  /**
   * Which limit in dollars this payment would break. Counted to the member who asks and not to the place's first one: or whoever asks about another member's wallet
   * could use up their own day there, and keep that member from paying.
   */
  private tooManyDollars(member: string | null, pays: number, place: number): "over_payment_cap" | "over_member_day" | "over_daily_cap" | null {
    const { aPayment, aMemberADay, aDayInAll } = LIMITS.dollars;
    if (pays > aPayment * DOLLAR) return "over_payment_cap";
    // As if this question were in the book already.
    const { all, theirs } = this.ctx.storage.sql.exec<{ all: number; theirs: number }>(
      `SELECT SUM(most) AS "all", SUM(own) AS theirs FROM (SELECT MAX(pays) AS most, MAX(iif(member IS ?1, pays, 0)) AS own
        FROM (SELECT claim, pays, member FROM agreed WHERE pays > 0 UNION ALL SELECT ?2, ?3, ?1) GROUP BY claim)`, member, place, pays).one();
    return theirs > aMemberADay * DOLLAR ? "over_member_day" : all > aDayInAll * DOLLAR ? "over_daily_cap" : null;
  }

  /** Take a place under every limit, or none. */
  claim(c: Claim): Claimed {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    this.forgetPlaces(now);
    const member = "member" in c.by ? c.by.member : null;
    const source = "source" in c.by ? c.by.source : null;

    // The same wallet, nonce and purpose again is the same place: only one of them can ever run.
    const mine = sql.exec<{ id: number; gwei: number; member: string | null; ran: number }>("SELECT id, gwei, member, ran FROM claim WHERE wallet = ? AND nonce = ? AND purpose = ?", c.wallet, c.nonce, c.purpose).toArray()[0];
    if (member && this.memberIsOver(member, c, mine?.id ?? 0)) return { refused: c.purpose === "create" ? "limit_new_wallets" : "limit_wallet" };
    if (!member && (c.purpose === "recover" || c.purpose === "out") && !this.hasRoom(c.purpose, c.wallet, mine?.id ?? 0)) return { refused: "limit_wallet" };

    const { pays = 0 } = c;
    const over = pays > 0 && this.tooManyDollars(member, pays, mine?.id ?? 0);
    if (over) return { refused: over };

    // Once a member's, a place stays that member's: asking again without a ticket, or with another member's, doesn't take it off their day.
    const owner = mine?.member ?? member;
    const gwei = Math.max(c.gwei, mine?.gwei ?? 0);
    const pot = potOf(c.purpose, owner);
    const most = LIMITS.total[pot];
    const held = (where = "", ...args: string[]) => this.number(`COALESCE(SUM(gwei), 0) AS n FROM claim WHERE ${POTS[pot]} AND id <> ?${where}`, mine?.id ?? 0, ...args);
    if (member && held(" AND member = ?", member) + gwei > most * LIMITS.perMember.share) return { refused: "limit_member" };
    if (source && !owner && LIMITS.withoutTicket.perSource.some(({ share }, i) => held(` AND ${COLUMNS[i]} = ?`, source[i]) + gwei > most * share)) return { refused: "limit_source" };
    // An owner can move their wallet's nonce by hand, and have a place at each. A stranger can only ask for one at each nonce that the owner's own key moves on from.
    const { perMember, perWallet } = LIMITS.withoutTicket;
    if (!owner && held(` AND wallet IN (${THEIRS})`, c.wallet) + gwei > most * perMember.share
      && this.number(`COUNT(*) AS n FROM claim WHERE ${POTS[pot]} AND gwei > 0 AND id <> ? AND wallet = ?`, mine?.id ?? 0, c.wallet) >= perWallet.aDay[pot as "recover" | "out"]) return { refused: "limit_member" };
    if (held() + gwei > most) return { refused: "limit_total" };

    const { id } = sql.exec<{ id: number }>(
      `INSERT INTO claim (at, wallet, nonce, purpose, gwei, member, source0, source1, source2) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT (wallet, nonce, purpose) DO UPDATE SET at = ?1, gwei = ?5, member = ?6, source0 = ?7, source1 = ?8, source2 = ?9, again = 0, ends = 0 RETURNING id`,
      now, c.wallet, c.nonce, c.purpose, gwei, owner, ...(source && !owner ? source : [null, null, null]),
    ).one();
    // The nonce was still free at `time`, so what we agreed to there before, and had ended by then, never ran. By the network's clock and not by ours alone: Base can stand still, and then
    // run what ours calls over. But no longer than a day, or one whose clock never goes on would keep it for as long as somebody asks.
    // Unless the book knows that one did run: then the Base node is behind, and it stays counted.
    if (!mine?.ran) this.forgetEnded(id, Math.max(Math.min(seconds(), c.time ?? 0) - MARGIN_SECONDS, seconds() - DAY_MS / 1000));
    const question = UNHEARD + crypto.randomUUID();
    sql.exec("INSERT INTO agreed (hash, claim, block, until, pays, member) VALUES (?, ?, ?, ?, ?, ?)", question, id, Number(c.block ?? 0), seconds() + UNHEARD_SECONDS, pays, member);
    this.lookAt(id, 0);
    this.wake();
    // One it is to make is remembered once it is made (cost). Its place among the member's is kept from here on.
    if (member && c.purpose !== "create" && this.walletsBut(member, c.wallet) < LIMITS.perMember.wallets) this.remember(c.wallet, id, member);
    return { id: question };
  }

  private remember(wallet: string, id: number, member: string): void {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO wallet (address, first_claim, member) VALUES (?, ?, ?)", wallet, id, member);
  }

  /** Coinbase has answered this very question. The place it was about, or null: the book has forgotten both. */
  private heard(question: string): number | null {
    return this.ctx.storage.sql.exec<{ claim: number }>("DELETE FROM agreed WHERE hash = ? RETURNING claim", question).toArray()[0]?.claim ?? null;
  }

  /** Drop a place nothing hangs on any more: no question about it is open, and the sponsor's yes was never given, or can't be used. */
  private drop(id: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM claim WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM agreed WHERE claim = ?1)", id);
    // And with it a wallet we only met there, unless it holds another place: then it was met at that one.
    sql.exec(`UPDATE wallet SET first_claim = (SELECT MIN(id) FROM claim WHERE wallet = address) WHERE first_claim = ?1
      AND NOT EXISTS (SELECT 1 FROM claim WHERE id = ?1) AND EXISTS (SELECT 1 FROM claim WHERE wallet = address)`, id);
    sql.exec("DELETE FROM wallet WHERE first_claim = ?1 AND NOT EXISTS (SELECT 1 FROM claim WHERE id = ?1)", id);
  }

  /**
   * The sponsor said a clear no. Give the place back, unless someone is still asking about
   * the same one or the sponsor agreed to one before: then money can still be spent on it.
   */
  release(question: string): void {
    const id = this.heard(question);
    if (id === null) return;
    this.lookAt(id, 0);
    this.drop(id);
  }

  /** The sponsor agreed to exactly this operation. When its yes can't be read for an end (`until` 0), the place is kept the whole day. */
  agreed(question: string, { hash, block, until }: Agreed): void {
    // What it pays, and for whom, as the book wrote it down when it was asked.
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO agreed (hash, claim, block, until, pays, member) SELECT ?, claim, ?, ?, pays, member FROM agreed WHERE hash = ?",
      hash, Number(block), until || seconds() + DAY_MS / 1000, question);
    const id = this.heard(question);
    if (id === null) return;
    this.lookAt(id, 0);
    this.wake();
  }

  /** Is it one we agreed to? Looked at before anything else about it is. */
  isAgreed(hash: string): boolean {
    return this.number("COUNT(*) AS n FROM agreed WHERE hash = ?", hash) > 0;
  }
  /**
   * May this one go to the bundler, and is it one we agreed to? Only for one its wallet has signed (relay.ts `send`): it counts for that wallet's
   * day from here on. Counted before it goes. Without a ticket the day is looked at again here: many can be agreed to before the first of them is sent.
   */
  maySend(hash: string): "yes" | "not agreed" | "often enough" | "day over" {
    const sql = this.ctx.storage.sql;
    const places = sql.exec<{ id: number; wallet: string; purpose: Purpose; member: string | null; sends: number; away: number }>(
      "SELECT c.id, c.wallet, c.purpose, c.member, a.sends, a.away FROM agreed a JOIN claim c ON c.id = a.claim WHERE a.hash = ?", hash).toArray();
    if (!places.length) return "not agreed";
    if (places.some((p) => p.sends >= LIMITS.sendsPerOperation)) return "often enough";
    if (places.every((p) => !p.away && !p.member && (p.purpose === "recover" || p.purpose === "out") && !this.hasRoom(p.purpose, p.wallet, p.id))) return "day over";
    sql.exec("UPDATE agreed SET sends = sends + 1, away = away + 1 WHERE hash = ?", hash);
    return "yes";
  }
  /** That one was turned away for certain: it doesn't count as sent. */
  turnedAway(hash: string): void {
    this.ctx.storage.sql.exec("UPDATE agreed SET away = away - 1 WHERE hash = ? AND away > 0", hash);
  }

  // ── Giving places back ─────────────────────────────────────────────────
  /** Look at this place at `when`, but not before the last yes on it has ended. With no yes left there is nothing to look for. `found`: what the look just now says. */
  private lookAt(id: number, when: number, found: { searched?: number; again?: 1; ends?: number } = {}): void {
    this.ctx.storage.sql.exec(`UPDATE claim SET look = COALESCE((SELECT MAX(?2, MAX(until) + ?3) FROM agreed WHERE claim = ?1), 0),
      searched = COALESCE(?4, searched), again = COALESCE(?5, again), ends = COALESCE(?6, ends) WHERE id = ?1`, id, when, MARGIN_SECONDS, found.searched ?? null, found.again ?? null, found.ends ?? null);
  }
  /** Forget the yeses on this place that ended by `ended`: none of those can run any more, and none did. */
  private forgetEnded(id: number, ended: number): void {
    this.ctx.storage.sql.exec("DELETE FROM agreed WHERE claim = ? AND until <= ?", id, ended);
    this.lookAt(id, 0);
  }
  /** When the timer runs next, as far as this process set it. */
  private wakes = 0;
  /** How many of the places that a look before didn't settle may still be looked at this hour. */
  private get moreLooks(): number { return Math.floor((LIMITS.again - this.used("again", "all")) / CALLS_EACH); }
  /** Set the timer for the first place due. Never later than it was: or whoever keeps asking would keep it from ever running. */
  private wake(): void {
    const again = this.moreLooks > 0 ? 0 : (hourOf(Date.now()) + HOUR_MS) / 1000;
    const next = this.number("COALESCE(MIN(iif(again, MAX(look, ?), look)), 0) AS n FROM claim WHERE look > 0", again);
    if (!next) return;
    const at = Math.max(next * 1000, Date.now() + 1000);
    if (this.wakes <= at && this.wakes > Date.now() - RETRY_SECONDS * 1000) return;
    this.wakes = at;
    void this.ctx.storage.setAlarm(at);
  }

  /** The places due, those waiting longest first: a full pot never holds up another. Those that are hard to settle come after all others, and only so many an hour. */
  private due(now: number): Due[] {
    const some = (again: 0 | 1, most: number) => this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT c.id, c.at, c.wallet, c.nonce, MAX(c.searched, MIN(a.block)) AS "from", MAX(a.until) AS until, c.again, c.ends FROM claim c JOIN agreed a ON a.claim = c.id
       WHERE c.look > 0 AND c.look <= ? AND c.again = ? GROUP BY c.id ORDER BY c.look, c.id LIMIT ?`, now, again, most,
    ).toArray() as unknown as Due[];
    const first = some(0, AT_ONCE);
    return [...first, ...some(1, Math.min(AT_ONCE - first.length, this.moreLooks))];
  }

  /** See what became of the places whose yes has ended, and give back those nobody used. */
  async alarm(): Promise<void> {
    const now = seconds();
    this.wakes = 0;
    const places = this.due(now);
    // Of more than a day ago: they count no more, whatever became of them.
    if (places.some((p) => p.at <= Date.now() - DAY_MS)) {
      this.forgetPlaces(Date.now());
      return this.wake();
    }
    const more = places.filter((p) => p.again).length;
    if (more) this.use("again", more * CALLS_EACH, [["all", LIMITS.again]]);
    const seen = await Promise.all(places.map((p) => whatRan(p, this.chain).catch(() => null)));
    for (const [i, { id, until, again }] of places.entries()) {
      const s = seen[i];
      // Not settled by this look. Again later, and each time later: by a quarter of the time since its yes ended. Every minute, one member could keep us asking all day.
      const later = now + Math.max(RETRY_SECONDS, Math.floor((now - until) / 4));
      if (s === null) this.lookAt(id, later, { again: 1 });
      // It may have been ours, so the place stays, and all of it is searched again. It doesn't count for the wallet's own day: a stranger can have asked for it. What
      // keeps a wallet's owner, who can move its nonce by hand, from holding a whole pot that way is the share (claim).
      else if (s !== "nothing" && "hidden" in s) this.lookAt(id, later, { again: 1, searched: 0, ends: s.hidden });
      // There is more to search. For one looked for again that has time: many at once then take one run of this timer, and not one each.
      else if (s !== "nothing" && "from" in s) this.lookAt(id, now + (again ? RETRY_SECONDS : 1), { searched: s.from });
      else if (s !== "nothing" && this.number("COUNT(*) AS n FROM agreed WHERE hash = ?", s.hash)) this.cost(s.hash, s.gwei, s.success, until);
      // Something ran, and there is a question here whose answer we never heard: it may have been a yes to that. Counted.
      else if (s !== "nothing" && this.number("COUNT(*) AS n FROM agreed WHERE claim = ? AND hash LIKE ?", id, `${UNHEARD}%`)) this.settle(id, s.gwei, null, until);
      else {
        // Not ours, or nothing at all. Only what the network had seen the end of (whatRan): a new request may be using the place again.
        this.forgetEnded(id, until);
        this.drop(id);
      }
    }
    this.wake();
  }

  /**
   * It ran, and this is what it really cost, by the network's own record. As a member's when it was agreed both ways. If it was to make a wallet, it has. Told again, with
   * every place at that nonce settled, nothing is written: anybody can ask about it. `worked`: one that ran and failed cost that much all the same, and paid nobody. `ended`: as in settle.
   */
  cost(hash: string, gwei: number, worked = true, ended = 0): void {
    const ran = this.ctx.storage.sql.exec<{ id: number; wallet: string; purpose: Purpose; member: string | null }>(
      "SELECT c.id, c.wallet, c.purpose, c.member FROM claim c JOIN agreed a ON a.claim = c.id WHERE a.hash = ? AND EXISTS (SELECT 1 FROM claim o WHERE o.wallet = c.wallet AND o.nonce = c.nonce AND o.look > 0) ORDER BY c.member IS NULL, c.id", hash).toArray()[0];
    if (!ran) return;
    if (ran.purpose === "create" && ran.member) this.remember(ran.wallet, ran.id, ran.member);
    this.settle(ran.id, gwei, worked ? hash : "", ended);
  }
  /**
   * What ran at this place's nonce is this place's. Nothing else at that nonce can run beside it, so nothing else there pays anybody. `paid`: the one that did, or "": none. null: one whose
   * answer we never heard may have. But the network can drop the block it ran in, and then another can run in its place: each of them counts until its yes has ended, by `ended`. Where one
   * still counts, the timer looks at the place once more.
   */
  private settle(id: number, gwei: number, paid: string | null, ended: number): void {
    const sql = this.ctx.storage.sql;
    const others = "pays > 0 AND iif(?2 IS NULL, hash NOT LIKE ?3, hash <> ?2)";
    sql.exec(`UPDATE agreed SET pays = 0 WHERE claim IN (SELECT id FROM claim WHERE (wallet, nonce) = (SELECT wallet, nonce FROM claim WHERE id = ?1)) AND ${others} AND until <= ?4`,
      id, paid, `${UNHEARD}%`, ended);
    const open = `EXISTS (SELECT 1 FROM agreed a WHERE a.claim = claim.id AND ${others})`;
    // Only what changes is written.
    sql.exec(`UPDATE claim SET look = iif(${open}, look, 0), ran = 1, gwei = iif(id = ?1, MIN(gwei, ?4), 0)
      WHERE (wallet, nonce) = (SELECT wallet, nonce FROM claim WHERE id = ?1) AND (ran = 0 OR (look > 0 AND NOT ${open}))`, id, paid, `${UNHEARD}%`, gwei);
  }
}
