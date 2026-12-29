// AdminMembers — Stage 5b operator surface, first cut.
//
// Source of truth:
//   bitcorn-research/specs/2026-05-20-stage-5b-admin-members-list.md
//
// Pure operational state visibility — no actions, no drill-down, no
// aggregate financial metrics (per spec §9). v1's job is "what do I
// have right now" — surfaces that generate the right questions for
// real operator use to name v2 follow-ups.
//
// ⚠ ONE DEPARTURE FROM THAT, ADDED DELIBERATELY AND UNDER ITS OWN AUTHORITY:
// the unidentified marker links out to Contacts with the pubkey prefilled
// (specs/2026-09-21-operator-nudge-for-unidentified-enrolled-members-spec.md,
// decision 3b81b7e). It is navigation, not an action on state — nothing here
// mutates — but "no drill-down" above is Stage 5b's rule and this is the
// later spec spending it. Recorded so the sentence is not read as current.
//
// ⚠ A SECOND DEPARTURE, and this one DOES mutate: the "Refresh public aliases"
// button (specs/2026-09-24-public-alias-refresh-spec.md §8.3, decision D7)
// POSTs a refresh of the treasury's public-alias store — gossip reads written
// to a local cache. It moves no funds and writes no contacts, but it is an
// action, so "no actions" above is no longer literally true either.
//
// Data: GET /api/admin/members (treasury-only via assertTreasury), plus
// GET /api/admin/members/public-aliases for the Public alias column and
// GET /api/admin/members/private-names for the Member-set name column (D8).
// Filter/sort: all client-side per spec §10.5; the dataset is small.
// Refresh: manual button + 60s auto-poll per spec §3.6.

import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  api,
  type AdminMembersResponse,
  type AdminMembersRow,
  type AdminPrivateNameRow,
  type AdminPublicAliasRow,
  type Contact,
  type LanePurpose,
  type MemberRevenueRow,
  type MemberStanding,
  type PublicAliasRefreshResult,
  type SubscriptionStateKey,
  findContact,
} from "../api/client";
import { Pill, stateToPill } from "../components/Pill";
import ErrorState from "../components/ErrorState";
import { buildRevenueLookup, fmtUsdCents } from "../components/subscriptionRevenueView";
import { paidThroughNote } from "../components/paidThroughNote";

/** Map a pubkey to its contact name, if any. Returns undefined when
 *  there is no contact entry for the pubkey. Distinct from
 *  resolveContactName() in client.ts (which falls back to a truncated
 *  pubkey string) — here the admin view renders the truncated pubkey
 *  itself in a secondary line, so we want to know "is there a name"
 *  separately rather than collapsing both states into one string.
 *  findContact() ignores case and, among case twins, picks the row the
 *  API uses. */
function findContactName(pubkey: string, contacts: Contact[]): string | undefined {
  return findContact(pubkey, contacts)?.name;
}

// ACCEPTED COPY — Ethan, a direct yes, 2026-09-28 (D4 spec §5). Centralized
// here so any later revision is a one-line edit rather than a sweep of the
// component.
//
// Known weakness, named by the spec and kept on the record after acceptance:
// neither string carries decision §2's central point — that the operator must
// go and FIND OUT the name, because it does not exist anywhere yet. "Add
// contact" reads like data entry for something already known. If it is ever
// revisited, a tooltip or helper line is the likely home.
const UNIDENTIFIED_MARKER = "Unidentified";
const ADD_CONTACT_CTA = "Add contact";

/** What the treasury can say about a member's name. FOUR states.
 *
 *  The treasury holds a name for a member if ANY of three reads has one: a
 *  contacts row, a member-set (private) name, or a real public alias (D8 call
 *  6, superseding D4's contacts-only trigger by reference).
 *
 *  `named` — a contacts name; the Member cell shows it, as before.
 *  `named-elsewhere` — no contacts name, but a private name or a real public
 *  alias; each shows in its own column, and the Member cell shows the bare
 *  pubkey with NO marker and NO Add-contact link (D4 treats mark and link as
 *  one affordance, so they clear together).
 *  `unidentified` is a CLAIM — "we looked in all three, and we hold no name" —
 *  and the marker is the UI making it. It needs ALL THREE reads to succeed.
 *  `unknown` is the absence of a claim: no name was found, but at least one
 *  read failed, so the treasury does not know whether it holds one and the
 *  roster must assert nothing. Collapsing the two makes the roster tell the
 *  operator it has identified nobody whenever an endpoint is down, which is
 *  false rather than merely degraded.
 *
 *  A union rather than a set of booleans, for the same reason the name and
 *  marker share one source: independent flags can disagree, and the
 *  disagreement renders. */
type Identity =
  | { kind: "named"; name: string }
  | { kind: "named-elsewhere" }
  | { kind: "unidentified" }
  | { kind: "unknown" };

/** The single place the four states are decided (spec 2026-09-25 §8.2, the
 *  four-arm composition — ACCEPTED, Ethan 2026-09-28). For each read, `null` means it FAILED —
 *  distinct from a successful read with no rows, which is a legitimate
 *  "nobody is named" and still marks. Only a public-alias outcome of `alias`
 *  counts as a name: "none announced", "no public channel" and "not checked
 *  yet" are not names. A stale alias kept after a failed lookup IS one — it is
 *  the last good value (D7 §3). */
function resolveIdentity(
  pubkey: string,
  contacts: Contact[] | null,
  privateNames: AdminPrivateNameRow[] | null,
  aliases: AdminPublicAliasRow[] | null,
): Identity {
  const contactName = contacts === null ? undefined : findContactName(pubkey, contacts);
  if (contactName !== undefined) return { kind: "named", name: contactName };
  const privateName = privateNames === null ? undefined : findPrivateName(pubkey, privateNames);
  if (privateName !== undefined || resolvePublicAlias(pubkey, aliases).kind === "alias") {
    return { kind: "named-elsewhere" };
  }
  if (contacts !== null && privateNames !== null && aliases !== null) return { kind: "unidentified" };
  return { kind: "unknown" };
}

// ─── Member-set name column ──────────────────────────────────────
//
// Spec: bitcorn-research specs/2026-09-25-member-name-signed-transport-spec.md
// §8.1 (decision D8, D6 §5 column 1). The Bitcorn-level name each member set
// on their own node and sent under its own signature — verified, validated
// and blocklist-checked by the treasury. It is a name the treasury holds, so
// it feeds Identity (clears D4's marker) but never the Member cell's text.

// ACCEPTED COPY — Ethan, 2026-09-28 (D8 spec §10, as proposed).
const PRIVATE_NAME_COLUMN = "Member-set name";
const PRIVATE_NAME_NOT_SET = "not set";
const PRIVATE_NAME_READ_FAILED_CELL = "—";
const PRIVATE_NAME_READ_FAILED_HEADER = "unavailable";

/** THREE states: the name, a successful read with no row, the read failed. */
type PrivateNameState =
  | { kind: "name"; name: string }
  | { kind: "not_set" }
  | { kind: "unavailable" };

function findPrivateName(pubkey: string, names: AdminPrivateNameRow[]): string | undefined {
  const needle = pubkey.toLowerCase();
  return names.find((n) => n.pubkey.toLowerCase() === needle)?.name;
}

function resolvePrivateName(pubkey: string, names: AdminPrivateNameRow[] | null): PrivateNameState {
  if (names === null) return { kind: "unavailable" };
  const name = findPrivateName(pubkey, names);
  return name !== undefined ? { kind: "name", name } : { kind: "not_set" };
}

// ─── Public alias column ─────────────────────────────────────────
//
// Spec: bitcorn-research specs/2026-09-24-public-alias-refresh-spec.md §7-§8
// (decision D7). What each member's node ANNOUNCES as its public Lightning
// alias, from the treasury's public-alias store. It stays out of the Member
// column. Since D8 call 6 a REAL alias (outcome `alias`) counts as a name the
// treasury holds, so it feeds Identity and clears D4's marker — reversing the
// public-alias spec's §8.1, which kept the marker blind to it.

// ACCEPTED COPY — accepted by action by Ethan, 2026-09-24 (D7 spec §10;
// recorded in the research vault). This marker was stale until 2026-09-28.
const PUBLIC_ALIAS_COLUMN = "Public alias";
const PUBLIC_ALIAS_NONE_ANNOUNCED = "none announced";
const PUBLIC_ALIAS_NOT_IN_GRAPH = "no public channel";
const PUBLIC_ALIAS_NOT_CHECKED = "not checked yet";
const PUBLIC_ALIAS_READ_FAILED_CELL = "—";
const PUBLIC_ALIAS_READ_FAILED_HEADER = "unavailable";
const PUBLIC_ALIAS_REFRESH_BUTTON = "Refresh public aliases";
function publicAliasRefreshMessage(r: PublicAliasRefreshResult): string {
  return (
    `Checked ${r.total}: ${r.alias} with an alias, ${r.none_announced} none announced, ` +
    `${r.not_in_graph} no public channel, ${r.failed} lookups failed.`
  );
}
// ACCEPTED COPY — accepted by action by Ethan, 2026-09-24 (recorded in the
// research vault). Originally the implementer's wording, not in D7 spec §10
// (which says only that a 409 "shows already running" and a failure "shows
// that the refresh failed").
const PUBLIC_ALIAS_REFRESH_IN_PROGRESS = "A public alias refresh is already running.";
const PUBLIC_ALIAS_REFRESH_FAILED = "Public alias refresh failed";

/** What the roster can say about a member's public alias. FIVE states.
 *
 *  `unavailable` is the column-wide read failure and asserts nothing per row;
 *  `not_checked` IS a per-row claim — "we have not learned this". Collapsing
 *  them would have the roster claim the treasury never checked anyone whenever
 *  the endpoint is down (spec §8.2). */
type PublicAliasState =
  | { kind: "alias"; alias: string }
  | { kind: "none_announced" }
  | { kind: "not_in_graph" }
  | { kind: "not_checked" }
  | { kind: "unavailable" };

function findPublicAliasRow(
  pubkey: string,
  aliases: AdminPublicAliasRow[],
): AdminPublicAliasRow | undefined {
  const needle = pubkey.toLowerCase();
  return aliases.find((a) => a.pubkey.toLowerCase() === needle);
}

/** The single place the cell is decided. `aliases === null` means the read
 *  FAILED — distinct from `[]`, a successful read with no rows. A failed LAST
 *  attempt over a definitive outcome renders the outcome (D7 §3): only the
 *  outcome is consulted here, never last_attempt_ok. */
function resolvePublicAlias(pubkey: string, aliases: AdminPublicAliasRow[] | null): PublicAliasState {
  if (aliases === null) return { kind: "unavailable" };
  const row = findPublicAliasRow(pubkey, aliases);
  if (row?.outcome === "alias" && row.alias) return { kind: "alias", alias: row.alias };
  if (row?.outcome === "none_announced") return { kind: "none_announced" };
  if (row?.outcome === "not_in_graph") return { kind: "not_in_graph" };
  return { kind: "not_checked" };
}

type AliasRefreshState =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "done"; result: PublicAliasRefreshResult }
  | { kind: "in_progress" }
  | { kind: "failed"; code?: string };

/** Stable empty list for the filter and sort paths, which genuinely do not
 *  care why contacts are missing — an unreadable list and an empty one both
 *  mean "no names to match or order by". Module-scope so the useMemo deps
 *  below do not see a new array identity on every render. */
const NO_CONTACTS: Contact[] = [];
/** Same, for the public-alias rows the search matches against. */
const NO_ALIASES: AdminPublicAliasRow[] = [];
/** Same, for the private-name rows the search matches against. */
const NO_PRIVATE_NAMES: AdminPrivateNameRow[] = [];

// ─── Constants ───────────────────────────────────────────────────

const POLL_INTERVAL_MS = 60_000;

const ALL_STATES: readonly SubscriptionStateKey[] = [
  "current",
  "prepay",
  "worker_lapsed",
  "routing_lapsed",
  "close_due",
  "external_peer",
  "unclassified",
  "not_yet_allocated",
  "missing",
  "no_channel",
];

const ALL_LANES: readonly LanePurpose[] = [
  "merchant_lane",
  "farmer_lane",
  "external_peer",
  "unclassified",
];

// State severity ranking per spec §3.4 (for column-header sort).
const STATE_SEVERITY: Record<SubscriptionStateKey, number> = {
  current: 0,
  prepay: 1,
  not_yet_allocated: 2,
  unclassified: 3,
  worker_lapsed: 4,
  routing_lapsed: 5,
  close_due: 6,
  missing: 7,
  external_peer: 8,
  no_channel: 9,
};

/** The page's lists, in order. Only the first is counted. */
const GROUPS: ReadonlyArray<{ standing: MemberStanding; title: string; note?: string }> = [
  { standing: "member", title: "Members" },
  { standing: "stopped", title: "Stopped paying", note: "Not counted as members. Their payments stay on record." },
  { standing: "other", title: "Not members", note: "Nodes that never paid, and other connections such as ACINQ." },
];

type SortColumn =
  | "pubkey"
  | "lane"
  | "state"
  | "tier"
  | "paid_through"
  | "last_payment"
  | "revenue"
  | "payments";
type SortDirection = "asc" | "desc";

type ViewState =
  | { kind: "loading" }
  | {
      kind: "ok";
      response: AdminMembersResponse;
      /** `null` means the contacts read FAILED — see Identity. Not the same
       *  as `[]`, which means it succeeded and the treasury names nobody. */
      contacts: Contact[] | null;
      revenue: Map<string, MemberRevenueRow>;
      /** `null` means the public-alias read FAILED — see PublicAliasState.
       *  Not the same as `[]`, a successful read with no rows. */
      aliases: AdminPublicAliasRow[] | null;
      /** `null` means the private-name read FAILED — see PrivateNameState.
       *  Not the same as `[]`, a successful read with no rows. */
      privateNames: AdminPrivateNameRow[] | null;
    }
  | { kind: "error"; code?: string; detail?: string };

// ─── Root component ──────────────────────────────────────────────

/** The public-alias read, failing to `null` (not `[]`) — see PublicAliasState. */
function fetchPublicAliases(): Promise<AdminPublicAliasRow[] | null> {
  return api
    .getAdminPublicAliases()
    .then((r) => r.aliases)
    .catch(() => null);
}

/** The private-name read, failing to `null` (not `[]`) — see PrivateNameState. */
function fetchPrivateNames(): Promise<AdminPrivateNameRow[] | null> {
  return api
    .getAdminPrivateNames()
    .then((r) => r.names)
    .catch(() => null);
}

export default function AdminMembers() {
  const [view, setView] = useState<ViewState>({ kind: "loading" });
  const [refreshing, setRefreshing] = useState(false);

  // Filters — all selected by default (no active filter).
  const [selectedStates, setSelectedStates] = useState<Set<SubscriptionStateKey>>(
    () => new Set(ALL_STATES),
  );
  const [selectedLanes, setSelectedLanes] = useState<Set<LanePurpose>>(
    () => new Set(ALL_LANES),
  );
  const [pubkeySearch, setPubkeySearch] = useState("");

  const filtersActive =
    selectedStates.size < ALL_STATES.length ||
    selectedLanes.size < ALL_LANES.length ||
    pubkeySearch.length > 0;

  // Sort — default paid_through ASC (per spec §2.4: lapsed members
  // surface to the top of the list).
  const [sort, setSort] = useState<{ column: SortColumn; direction: SortDirection }>(
    { column: "paid_through", direction: "asc" },
  );

  const fetchMembers = useCallback(async () => {
    setRefreshing(true);
    try {
      // Members + contacts + revenue in parallel — same pattern
      // Dashboard.tsx and ChannelsPage use for cross-pubkey name
      // resolution. The contacts and revenue calls are best-effort:
      // a failure there shouldn't hide the members list, just fall
      // back to pubkey-only display / em-dash revenue cells.
      //
      // ⚠ Contacts fails to `null`, NOT to `[]`. An empty array is a real
      // answer — the treasury read its contacts and names nobody — and the
      // unidentified marker is correct on every row. A failed read is not an
      // answer at all, and marking every row would have the roster assert
      // something it has no basis for. The two must stay distinguishable all
      // the way to the cell; see Identity.
      //
      // The public-alias read follows the contacts convention exactly: it
      // fails to `null`, never `[]`, so the column can say "unavailable"
      // rather than claim nobody has been checked. The poll only READS it;
      // nothing here triggers a refresh. The private-name read (D8) follows
      // the same convention.
      const [response, contacts, revenueResponse, aliases, privateNames] = await Promise.all([
        api.getAdminMembers(),
        api.getContacts().catch(() => null),
        api.getAdminSubscriptionRevenue().catch(() => null),
        fetchPublicAliases(),
        fetchPrivateNames(),
      ]);
      setView({
        kind: "ok",
        response,
        contacts,
        revenue: buildRevenueLookup(revenueResponse?.members ?? []),
        aliases,
        privateNames,
      });
    } catch (err: any) {
      setView({
        kind: "error",
        code: err?.code,
        detail: err?.detail ?? err?.message,
      });
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchMembers();
    const id = setInterval(() => void fetchMembers(), POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchMembers]);

  // Button-only refresh of the treasury's public-alias store (spec §8.3).
  // Never silent: success shows the counts, a 409 says one is already
  // running, anything else says it failed.
  const [aliasRefresh, setAliasRefresh] = useState<AliasRefreshState>({ kind: "idle" });
  const refreshPublicAliases = useCallback(async () => {
    setAliasRefresh({ kind: "running" });
    try {
      const result = await api.refreshAdminPublicAliases();
      setAliasRefresh({ kind: "done", result });
      // Refetch only the alias read — the rest of the roster is unchanged.
      const aliases = await fetchPublicAliases();
      setView((v) => (v.kind === "ok" ? { ...v, aliases } : v));
    } catch (err: any) {
      if (err?.status === 409) setAliasRefresh({ kind: "in_progress" });
      else setAliasRefresh({ kind: "failed", code: err?.code ?? err?.message });
    }
  }, []);

  return (
    <div className="admin-members-page">
      <PageHeader
        fetchedAt={view.kind === "ok" ? view.response.fetched_at : null}
        onRefresh={() => void fetchMembers()}
        refreshing={refreshing}
        onRefreshAliases={() => void refreshPublicAliases()}
        aliasRefreshRunning={aliasRefresh.kind === "running"}
      />
      <AliasRefreshNotice state={aliasRefresh} />
      {view.kind === "loading" && <LoadingSkeleton />}
      {view.kind === "error" && (
        <ErrorState message={errorMessageFor(view.code)} detail={view.detail} onRetry={fetchMembers} />
      )}
      {view.kind === "ok" && (
        <AdminMembersBody
          response={view.response}
          contacts={view.contacts}
          revenue={view.revenue}
          aliases={view.aliases}
          privateNames={view.privateNames}
          selectedStates={selectedStates}
          setSelectedStates={setSelectedStates}
          selectedLanes={selectedLanes}
          setSelectedLanes={setSelectedLanes}
          pubkeySearch={pubkeySearch}
          setPubkeySearch={setPubkeySearch}
          filtersActive={filtersActive}
          sort={sort}
          setSort={setSort}
        />
      )}
    </div>
  );
}

// ─── Body (composed when data loads ok) ──────────────────────────

function AdminMembersBody({
  response,
  contacts,
  revenue,
  aliases,
  privateNames,
  selectedStates,
  setSelectedStates,
  selectedLanes,
  setSelectedLanes,
  pubkeySearch,
  setPubkeySearch,
  filtersActive,
  sort,
  setSort,
}: {
  response: AdminMembersResponse;
  contacts: Contact[] | null;
  revenue: Map<string, MemberRevenueRow>;
  aliases: AdminPublicAliasRow[] | null;
  privateNames: AdminPrivateNameRow[] | null;
  selectedStates: Set<SubscriptionStateKey>;
  setSelectedStates: (s: Set<SubscriptionStateKey>) => void;
  selectedLanes: Set<LanePurpose>;
  setSelectedLanes: (s: Set<LanePurpose>) => void;
  pubkeySearch: string;
  setPubkeySearch: (s: string) => void;
  filtersActive: boolean;
  sort: { column: SortColumn; direction: SortDirection };
  setSort: (s: { column: SortColumn; direction: SortDirection }) => void;
}) {
  // Filter and sort don't care WHY names are missing — an unreadable list and
  // an empty one both mean "nothing to match or order by". Only the cell needs
  // the distinction, so only the cell is handed the nullable.
  const known = contacts ?? NO_CONTACTS;
  const knownAliases = aliases ?? NO_ALIASES;
  const knownPrivateNames = privateNames ?? NO_PRIVATE_NAMES;

  const filtered = useMemo(() => {
    const needle = pubkeySearch.toLowerCase();
    return response.members.filter((row) => {
      if (!selectedStates.has(row.subscription_state)) return false;
      if (!selectedLanes.has(row.lane_purpose)) return false;
      if (needle) {
        // Match against contact name, member-set name, public alias OR
        // pubkey — operators searching by any of them should find the row.
        // Case-insensitive substring on both sides.
        const name = findContactName(row.member_pubkey, known);
        const matchesName = name?.toLowerCase().includes(needle) ?? false;
        const privateName = findPrivateName(row.member_pubkey, knownPrivateNames);
        const matchesPrivateName = privateName?.toLowerCase().includes(needle) ?? false;
        const publicAlias = findPublicAliasRow(row.member_pubkey, knownAliases)?.alias;
        const matchesAlias = publicAlias?.toLowerCase().includes(needle) ?? false;
        const matchesPubkey = row.member_pubkey.toLowerCase().includes(needle);
        if (!matchesName && !matchesPrivateName && !matchesAlias && !matchesPubkey) return false;
      }
      return true;
    });
  }, [response.members, known, knownPrivateNames, knownAliases, selectedStates, selectedLanes, pubkeySearch]);

  const sorted = useMemo(
    () => sortRows(filtered, sort, known, revenue),
    [filtered, sort, known, revenue],
  );

  return (
    <>
      <DistributionCounter totals={response.totals} />
      <FilterBar
        selectedStates={selectedStates}
        setSelectedStates={setSelectedStates}
        selectedLanes={selectedLanes}
        setSelectedLanes={setSelectedLanes}
        pubkeySearch={pubkeySearch}
        setPubkeySearch={setPubkeySearch}
        filtersActive={filtersActive}
        onReset={() => {
          setSelectedStates(new Set(ALL_STATES));
          setSelectedLanes(new Set(ALL_LANES));
          setPubkeySearch("");
        }}
      />
      {response.members.length === 0 ? (
        <EmptyPanel message="No members yet. The treasury has no channel peers and no subscription enrollments." />
      ) : sorted.length === 0 ? (
        <EmptyPanel message="No members match the active filters." />
      ) : (
        GROUPS.map(({ standing, title, note }) => {
          const rows = sorted.filter((r) => r.standing === standing);
          return rows.length === 0 ? null : (
            <MembersTable
              key={standing}
              title={title}
              note={note}
              rows={rows}
              contacts={contacts}
              revenue={revenue}
              aliases={aliases}
              privateNames={privateNames}
              sort={sort}
              setSort={setSort}
            />
          );
        })
      )}
    </>
  );
}

// ─── Sorting ─────────────────────────────────────────────────────

function sortRows(
  rows: AdminMembersRow[],
  sort: { column: SortColumn; direction: SortDirection },
  contacts: Contact[],
  revenue: Map<string, MemberRevenueRow>,
): AdminMembersRow[] {
  const dir = sort.direction === "asc" ? 1 : -1;
  const copy = [...rows];
  copy.sort((a, b) => dir * compareRows(a, b, sort.column, contacts, revenue));
  return copy;
}

// Revenue rows are keyed by lowercased pubkey (subscription tables
// store lowercased); member pubkeys come from lnd_channels, so
// normalize before the lookup or the join silently misses.
function findRevenue(
  pubkey: string,
  revenue: Map<string, MemberRevenueRow>,
): MemberRevenueRow | undefined {
  return revenue.get(pubkey.toLowerCase());
}

function compareRows(
  a: AdminMembersRow,
  b: AdminMembersRow,
  column: SortColumn,
  contacts: Contact[],
  revenue: Map<string, MemberRevenueRow>,
): number {
  switch (column) {
    case "pubkey": {
      // "Member" column sort — by contact name when known, else by
      // pubkey. Named entries sort alphabetically among themselves;
      // unnamed entries sort alphabetically by pubkey AFTER named
      // entries. Operators thinking "alphabetical by name" get the
      // expected ordering for the entries they actually identify by
      // name; unnamed entries fall through to the existing hex sort.
      const nameA = findContactName(a.member_pubkey, contacts);
      const nameB = findContactName(b.member_pubkey, contacts);
      if (nameA && nameB) return nameA.localeCompare(nameB);
      if (nameA) return Number.NEGATIVE_INFINITY; // named first
      if (nameB) return Number.POSITIVE_INFINITY;
      return a.member_pubkey.localeCompare(b.member_pubkey);
    }
    case "lane":
      return a.lane_purpose.localeCompare(b.lane_purpose);
    case "state":
      return STATE_SEVERITY[a.subscription_state] - STATE_SEVERITY[b.subscription_state];
    case "tier": {
      // Non-row rows (tier=null) sort to the end regardless of direction.
      // The dir multiplier in sortRows() would flip them on desc; the
      // null-last guard here keeps non-row rows pinned to the bottom.
      if (a.current_tier === null && b.current_tier === null) return 0;
      if (a.current_tier === null) return Number.POSITIVE_INFINITY;
      if (b.current_tier === null) return Number.NEGATIVE_INFINITY;
      return STATE_SEVERITY[a.current_tier] - STATE_SEVERITY[b.current_tier];
    }
    case "paid_through":
      return compareNullableNumber(a.paid_through, b.paid_through);
    case "last_payment":
      return compareNullableNumber(a.last_payment_at, b.last_payment_at);
    // Members with no on-chain payments have no revenue row — treat as
    // null so they pin to the end regardless of direction, like the
    // other nullable columns.
    case "revenue":
      return compareNullableNumber(
        findRevenue(a.member_pubkey, revenue)?.total_sats ?? null,
        findRevenue(b.member_pubkey, revenue)?.total_sats ?? null,
      );
    case "payments":
      return compareNullableNumber(
        findRevenue(a.member_pubkey, revenue)?.payment_count ?? null,
        findRevenue(b.member_pubkey, revenue)?.payment_count ?? null,
      );
  }
}

// NULLS-last regardless of direction. Returning ±Infinity for nulls
// ensures the dir multiplier in sortRows can't unintentionally flip
// nulls to the top on desc — Infinity * -1 === -Infinity, but the
// caller never compares nulls to non-nulls via the dir-flipped path
// because we return the extremity once and short-circuit. Net effect:
// null values stay pinned at the end.
function compareNullableNumber(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return Number.POSITIVE_INFINITY;
  if (b === null) return Number.NEGATIVE_INFINITY;
  return a - b;
}

// ─── Sub-components ──────────────────────────────────────────────

function PageHeader({
  fetchedAt,
  onRefresh,
  refreshing,
  onRefreshAliases,
  aliasRefreshRunning,
}: {
  fetchedAt: number | null;
  onRefresh: () => void;
  refreshing: boolean;
  onRefreshAliases: () => void;
  aliasRefreshRunning: boolean;
}) {
  return (
    <header className="admin-members-header">
      <div className="admin-members-title">
        <span className="sub-panel-glyph" aria-hidden>◆</span>
        <h1>Members</h1>
      </div>
      <div className="admin-members-header-right">
        {fetchedAt && (
          <span className="admin-members-freshness">
            Treasury operator view — {formatDateTime(fetchedAt)}
          </span>
        )}
        <button className="sub-btn" onClick={onRefresh} disabled={refreshing}>
          {refreshing ? "Refreshing…" : "Refresh now"}
        </button>
        <button className="sub-btn" onClick={onRefreshAliases} disabled={aliasRefreshRunning}>
          {PUBLIC_ALIAS_REFRESH_BUTTON}
        </button>
      </div>
    </header>
  );
}

/** The refresh button's outcome, one line. Renders nothing while idle or
 *  running — the disabled button is the running signal. */
function AliasRefreshNotice({ state }: { state: AliasRefreshState }) {
  if (state.kind === "idle" || state.kind === "running") return null;
  const text =
    state.kind === "done"
      ? publicAliasRefreshMessage(state.result)
      : state.kind === "in_progress"
        ? PUBLIC_ALIAS_REFRESH_IN_PROGRESS
        : `${PUBLIC_ALIAS_REFRESH_FAILED}${state.code ? ` (${state.code})` : ""}.`;
  return <p className="admin-members-alias-refresh sub-muted">{text}</p>;
}

function DistributionCounter({ totals }: { totals: AdminMembersResponse["totals"] }) {
  return (
    <section className="admin-members-distribution">
      <div className="admin-members-distribution-pills">
        {ALL_STATES.map((state) => {
          const pill = stateToPill(state);
          const count = totals.by_state[state] ?? 0;
          return (
            <span
              key={state}
              className={`admin-members-distribution-pill${count === 0 ? " is-zero" : ""}`}
            >
              <Pill kind={pill.kind} label={`${pill.label} ${count}`} />
            </span>
          );
        })}
      </div>
      <div className="admin-members-distribution-total">
        Total: {totals.total_members} member{totals.total_members === 1 ? "" : "s"}
      </div>
    </section>
  );
}

function FilterBar({
  selectedStates,
  setSelectedStates,
  selectedLanes,
  setSelectedLanes,
  pubkeySearch,
  setPubkeySearch,
  filtersActive,
  onReset,
}: {
  selectedStates: Set<SubscriptionStateKey>;
  setSelectedStates: (s: Set<SubscriptionStateKey>) => void;
  selectedLanes: Set<LanePurpose>;
  setSelectedLanes: (s: Set<LanePurpose>) => void;
  pubkeySearch: string;
  setPubkeySearch: (s: string) => void;
  filtersActive: boolean;
  onReset: () => void;
}) {
  return (
    <section className="admin-members-filters">
      <FilterDropdown<SubscriptionStateKey>
        label="State"
        options={ALL_STATES}
        selected={selectedStates}
        setSelected={setSelectedStates}
        formatOption={(s) => s}
      />
      <FilterDropdown<LanePurpose>
        label="Lane"
        options={ALL_LANES}
        selected={selectedLanes}
        setSelected={setSelectedLanes}
        formatOption={(l) => l}
      />
      <input
        aria-label="Search pubkey"
        type="text"
        className="admin-members-search"
        placeholder="Search pubkey…"
        value={pubkeySearch}
        onChange={(e) => setPubkeySearch(e.target.value)}
      />
      {filtersActive && (
        <button className="sub-link sub-link-button" onClick={onReset}>
          Reset filters
        </button>
      )}
    </section>
  );
}

function FilterDropdown<T extends string>({
  label,
  options,
  selected,
  setSelected,
  formatOption,
}: {
  label: string;
  options: readonly T[];
  selected: Set<T>;
  setSelected: (s: Set<T>) => void;
  formatOption: (opt: T) => string;
}) {
  const allSelected = selected.size === options.length;
  const summary = allSelected
    ? `${label}: all`
    : `${label}: ${selected.size}/${options.length}`;
  const toggle = (opt: T) => {
    const next = new Set(selected);
    if (next.has(opt)) next.delete(opt);
    else next.add(opt);
    setSelected(next);
  };
  return (
    <details className="admin-members-filter-dropdown">
      <summary>{summary}</summary>
      <div className="admin-members-filter-options">
        {options.map((opt) => (
          <label key={opt} className="admin-members-filter-option">
            <input
              type="checkbox"
              checked={selected.has(opt)}
              onChange={() => toggle(opt)}
            />
            <span>{formatOption(opt)}</span>
          </label>
        ))}
      </div>
    </details>
  );
}

function MembersTable({
  title,
  note,
  rows,
  contacts,
  revenue,
  aliases,
  privateNames,
  sort,
  setSort,
}: {
  title: string;
  note?: string;
  rows: AdminMembersRow[];
  contacts: Contact[] | null;
  revenue: Map<string, MemberRevenueRow>;
  aliases: AdminPublicAliasRow[] | null;
  privateNames: AdminPrivateNameRow[] | null;
  sort: { column: SortColumn; direction: SortDirection };
  setSort: (s: { column: SortColumn; direction: SortDirection }) => void;
}) {
  const handleSort = (column: SortColumn) => {
    if (sort.column === column) {
      setSort({ column, direction: sort.direction === "asc" ? "desc" : "asc" });
    } else {
      setSort({ column, direction: "asc" });
    }
  };
  return (
    <section className="sub-panel">
      <div className="sub-panel-header">
        <div className="sub-panel-title">
          <h2>{title} ({rows.length})</h2>
        </div>
        {note && <span className="sub-muted">{note}</span>}
      </div>
      <table className="admin-members-table">
        <thead>
          <tr>
            <SortHeader column="pubkey" sort={sort} onSort={handleSort}>Member</SortHeader>
            {/* Not sortable, like Public alias (D8 spec §8.1). The header
                carries the column-wide read failure. */}
            <th>
              {PRIVATE_NAME_COLUMN}
              {privateNames === null && <span className="sub-muted"> {PRIVATE_NAME_READ_FAILED_HEADER}</span>}
            </th>
            {/* Not sortable — the Member column's sort is unchanged (spec §7).
                The header carries the column-wide read failure. */}
            <th>
              {PUBLIC_ALIAS_COLUMN}
              {aliases === null && <span className="sub-muted"> {PUBLIC_ALIAS_READ_FAILED_HEADER}</span>}
            </th>
            <SortHeader column="lane" sort={sort} onSort={handleSort}>Lane</SortHeader>
            <SortHeader column="state" sort={sort} onSort={handleSort}>State</SortHeader>
            <SortHeader column="tier" sort={sort} onSort={handleSort}>Tier</SortHeader>
            <SortHeader column="paid_through" sort={sort} onSort={handleSort}>Paid through</SortHeader>
            <SortHeader column="last_payment" sort={sort} onSort={handleSort}>Last payment</SortHeader>
            <SortHeader column="revenue" sort={sort} onSort={handleSort}>Revenue</SortHeader>
            <SortHeader column="payments" sort={sort} onSort={handleSort}>Payments</SortHeader>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <MemberRow
              key={row.member_pubkey}
              row={row}
              identity={resolveIdentity(row.member_pubkey, contacts, privateNames, aliases)}
              privateName={resolvePrivateName(row.member_pubkey, privateNames)}
              publicAlias={resolvePublicAlias(row.member_pubkey, aliases)}
              revenue={findRevenue(row.member_pubkey, revenue)}
            />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function SortHeader({
  column,
  sort,
  onSort,
  children,
}: {
  column: SortColumn;
  sort: { column: SortColumn; direction: SortDirection };
  onSort: (c: SortColumn) => void;
  children: React.ReactNode;
}) {
  const active = sort.column === column;
  const arrow = active ? (sort.direction === "asc" ? "↑" : "↓") : "";
  return (
    <th onClick={() => onSort(column)} className={`admin-sortable${active ? " is-active" : ""}`}>
      {children} <span className="admin-sort-arrow" aria-hidden>{arrow}</span>
    </th>
  );
}

function MemberRow({
  row,
  identity,
  privateName,
  publicAlias,
  revenue,
}: {
  row: AdminMembersRow;
  identity: Identity;
  privateName: PrivateNameState;
  publicAlias: PublicAliasState;
  revenue: MemberRevenueRow | undefined;
}) {
  const pill = stateToPill(row.subscription_state);
  return (
    <tr>
      <td>
        <PubkeyCell pubkey={row.member_pubkey} identity={identity} />
      </td>
      <td>
        <PrivateNameCell state={privateName} />
      </td>
      <td>
        <PublicAliasCell state={publicAlias} />
      </td>
      <td>{formatLane(row.lane_purpose)}</td>
      <td>
        <Pill kind={pill.kind} label={pill.label} />
      </td>
      <td>{row.current_tier ?? <span className="sub-muted">—</span>}</td>
      <td>{formatPaidThrough(row.paid_through, row.last_payment_at)}</td>
      <td>{formatLastPayment(row.last_payment_at, row.last_payment_amount_sats)}</td>
      <td>{formatRevenue(revenue)}</td>
      <td>{revenue ? revenue.payment_count : <span className="sub-muted">—</span>}</td>
    </tr>
  );
}

/** One arm per PrivateNameState, decided once upstream in resolvePrivateName.
 *  Only the name renders as primary text. */
function PrivateNameCell({ state }: { state: PrivateNameState }) {
  switch (state.kind) {
    case "name":
      return <span className="admin-members-private-name">{state.name}</span>;
    case "not_set":
      return <span className="sub-muted">{PRIVATE_NAME_NOT_SET}</span>;
    case "unavailable":
      return <span className="sub-muted">{PRIVATE_NAME_READ_FAILED_CELL}</span>;
  }
}

/** One arm per PublicAliasState — the state was decided once, upstream, in
 *  resolvePublicAlias. Only the alias itself renders as primary text; every
 *  other state is muted, so no fallback reads like a name. */
function PublicAliasCell({ state }: { state: PublicAliasState }) {
  switch (state.kind) {
    case "alias":
      return <span className="admin-members-public-alias">{state.alias}</span>;
    case "none_announced":
      return <span className="sub-muted">{PUBLIC_ALIAS_NONE_ANNOUNCED}</span>;
    case "not_in_graph":
      return <span className="sub-muted">{PUBLIC_ALIAS_NOT_IN_GRAPH}</span>;
    case "not_checked":
      return <span className="sub-muted">{PUBLIC_ALIAS_NOT_CHECKED}</span>;
    case "unavailable":
      return <span className="sub-muted">{PUBLIC_ALIAS_READ_FAILED_CELL}</span>;
  }
}

function PubkeyCell({
  pubkey,
  identity,
}: {
  pubkey: string;
  identity: Identity;
}) {
  const [copied, setCopied] = useState(false);
  const short = `${pubkey.slice(0, 8)}…${pubkey.slice(-8)}`;
  const markCopied = () => {
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const handleCopy = async () => {
    // Try the modern clipboard API first. It rejects in HTTP contexts
    // (i.e., when the operator accesses the treasury via a Tailscale
    // IP over plain HTTP rather than HTTPS or localhost) — that's the
    // expected operator workflow, so the rejection path is the common
    // one, not the exception. We catch and fall through to the legacy
    // textarea+execCommand path rather than failing silently.
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(pubkey);
        markCopied();
        return;
      } catch {
        // fall through
      }
    }
    const ta = document.createElement("textarea");
    ta.value = pubkey;
    ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { if (document.execCommand("copy")) markCopied(); } catch { /* clipboard unavailable */ }
    document.body.removeChild(ta);
  };
  // ONE value drives every branch. Name, marker and silence are three arms of
  // the same Identity, resolved once in resolveIdentity() — spec §2.2:
  // "computing the marker on the same data that resolves the name is what
  // guarantees they cannot disagree." A row showing a name AND the marker is
  // not prevented here; it is unrepresentable.
  //
  // The lookup's case-insensitivity comes along for free, which is what §3
  // requires: an uppercase-entered contacts row against a lowercase roster
  // pubkey is the SAME member, and a case-sensitive test would nudge the
  // operator to go find a name the treasury already holds.
  //
  // `unknown` (no name found, and a name read failed) and `named-elsewhere`
  // (the name lives in the Member-set name or Public alias column) both render
  // as the bare pubkey — identical to the pre-marker display. The marker is a
  // claim; it needs every read to have answered, and none to hold a name.
  const identified = identity.kind === "named";

  // Two-line layout when a contact exists: name on top (sans-serif,
  // primary text), truncated pubkey on bottom (--font-id, muted).
  // Click still copies the full pubkey — operator's support-workflow
  // affordance preserved.
  //
  // When no contacts row exists the pubkey STAYS VISIBLE and the marker sits
  // beside it (§4.2) — it is the only durable handle the operator has on an
  // unnamed row, and what they read out during the out-of-band conversation.
  // The link is a SIBLING of the copy button, not a child: an <a> nested in a
  // <button> is invalid HTML and unreachable by keyboard.
  return (
    <div className="admin-members-member-cell">
      <button
        type="button"
        className={`admin-members-pubkey${identified ? " has-contact" : ""}`}
        onClick={handleCopy}
        title={pubkey}
      >
        {identity.kind === "named" ? (
          <span className="admin-members-pubkey-stack">
            <span className="admin-members-contact-name">{identity.name}</span>
            <code className="admin-members-pubkey-short">{short}</code>
          </span>
        ) : (
          <code className="ident">{short}</code>
        )}
        {copied && <span className="admin-members-pubkey-copied">copied</span>}
      </button>
      {identity.kind === "unidentified" && (
        <span className="admin-members-unidentified">
          <span className="admin-members-unidentified-marker">{UNIDENTIFIED_MARKER}</span>
          {/* Pubkey only — spec §7. Prefilling a name, or a GUESS at one,
              would invert the decision's entire point. */}
          <Link
            className="admin-members-unidentified-link"
            to={`/contacts?pubkey=${encodeURIComponent(pubkey)}`}
          >
            {ADD_CONTACT_CTA}
          </Link>
        </span>
      )}
    </div>
  );
}

function LoadingSkeleton() {
  return (
    <section className="sub-panel sub-panel-skeleton">
      <div className="sub-skeleton-line" style={{ width: "40%" }} />
      <div className="sub-skeleton-line" style={{ width: "60%" }} />
      <div className="sub-skeleton-line" style={{ width: "50%" }} />
      <div className="sub-skeleton-line" style={{ width: "55%" }} />
    </section>
  );
}

function EmptyPanel({ message }: { message: string }) {
  return (
    <section className="sub-panel">
      <p className="sub-body-copy">{message}</p>
    </section>
  );
}

// Mirror the SubscriptionPanel's view-kind discrimination (per spec
// §3.5 + Phase 4 spec §10 #4): transport_unreachable gets distinct
// copy from generic infrastructure / network errors. Rendering lives
// in the shared components/ErrorState.tsx.
function errorMessageFor(code?: string): string {
  return code === "treasury_unreachable"
    ? "Couldn't reach the treasury. Click Try again to retry."
    : "Couldn't load members list.";
}

// ─── Formatters ──────────────────────────────────────────────────

function formatDateTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatLane(lane: LanePurpose): string {
  return lane.replace(/_/g, " ");
}

function formatPaidThrough(ms: number | null, lastPaymentAt: number | null): React.ReactNode {
  if (ms === null) return <span className="sub-muted">—</span>;
  const date = new Date(ms).toLocaleDateString(undefined, {
    year: "numeric", month: "short", day: "numeric",
  });
  return (
    <span>
      <span>{date}</span> <span className="sub-muted">{paidThroughNote(ms, lastPaymentAt, Date.now())}</span>
    </span>
  );
}

// All-time on-chain revenue (kind='onchain' sums from the revenue
// endpoint). Members with no payment history have no revenue row —
// render the same em-dash as the other empty cells. USD is the value
// at receipt, shown only when at least one payment captured a price.
function formatRevenue(revenue: MemberRevenueRow | undefined): React.ReactNode {
  if (!revenue) return <span className="sub-muted">—</span>;
  return (
    <span>
      <span>{revenue.total_sats.toLocaleString()} sats</span>{" "}
      {revenue.total_usd_cents > 0 && (
        <span className="sub-muted">≈ {fmtUsdCents(revenue.total_usd_cents)}</span>
      )}
    </span>
  );
}

function formatLastPayment(ms: number | null, amountSats: number | null): React.ReactNode {
  if (ms === null) return <span className="sub-muted">—</span>;
  const date = new Date(ms).toLocaleDateString(undefined, {
    year: "numeric", month: "short", day: "numeric",
  });
  // A payment's time is its block's, which can run up to about 2 h ahead of the clock.
  const daysAgo = Math.max(0, Math.floor((Date.now() - ms) / 86_400_000));
  const ago =
    daysAgo === 0 ? "(today)" : daysAgo === 1 ? "(yesterday)" : `(${daysAgo}d ago)`;
  return (
    <span>
      <span>{date}</span>{" "}
      {amountSats !== null && (
        <span className="sub-muted">— {amountSats.toLocaleString()} sats </span>
      )}
      <span className="sub-muted">{ago}</span>
    </span>
  );
}
