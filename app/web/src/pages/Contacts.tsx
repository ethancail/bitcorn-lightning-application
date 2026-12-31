import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, type Contact, truncPubkey, fmtSats, normalizeContactPubkey, CONTACT_PUBKEY_REFUSAL } from "../api/client";

// ACCEPTED COPY — Ethan, 2026-09-25 (spec 2026-09-24-public-alias-refresh §10).
// sync-peers no longer adds a contact for a peer with no real alias, so the line
// carries the counts of peers it deliberately left out.
type SyncCounts = {
  added: number;
  skipped: number;
  none_announced: number;
  not_in_graph: number;
  failed: number;
};
function syncCompleteMessage(c: SyncCounts): string {
  return (
    `Sync complete: ${c.added} added, ${c.skipped} already in contacts. ` +
    `Not added: ${c.none_announced} announced no alias, ${c.not_in_graph} not in the public graph, ` +
    `${c.failed} lookups failed.`
  );
}

// ─── Tag Editor ──────────────────────────────────────────────────────────────

const LANE_TAGS = ["merchant", "farmer"] as const;
// Every tag the treasury's API reads a peer's lane from (lanePurpose.ts).
const LANE_PURPOSE_TAGS = ["external", "external-peer", "merchant", "merchant-lane", "farmer", "farmer-lane"];

function TagEditor({
  tags,
  onChange,
  isTreasury,
}: {
  tags: string[];
  onChange: (tags: string[]) => void;
  isTreasury: boolean;
}) {
  const [input, setInput] = useState("");

  function addTag(tag: string) {
    const t = tag.trim().toLowerCase();
    if (!t || tags.includes(t)) return;
    // Lane tags are mutually exclusive — adding one removes the other
    if (t === "merchant") onChange([...tags.filter((x) => x !== "farmer"), t]);
    else if (t === "farmer") onChange([...tags.filter((x) => x !== "merchant"), t]);
    else onChange([...tags, t]);
  }

  function removeTag(tag: string) {
    onChange(tags.filter((t) => t !== tag));
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      addTag(input);
      setInput("");
    }
  }

  const activeLane = tags.find((t) => LANE_TAGS.includes(t as typeof LANE_TAGS[number]));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {/* Lane toggles — treasury only */}
      {isTreasury && (
        <div>
          <div style={{ fontSize: "0.875rem", color: "var(--text-3)", marginBottom: 4, fontFamily: "var(--mono)" }}>
            Channel role
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            {LANE_TAGS.map((lane) => {
              const isActive = activeLane === lane;
              return (
                <button
                  key={lane}
                  type="button"
                  className={`btn ${isActive ? "btn-primary" : "btn-outline"}`}
                  style={{ fontSize: "0.875rem", padding: "4px 14px", textTransform: "capitalize" }}
                  onClick={() => {
                    if (isActive) removeTag(lane);
                    else addTag(lane);
                  }}
                >
                  {lane === "merchant" ? "↗ Merchant" : "↙ Farmer"}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Current tags as pills */}
      {tags.length > 0 && (
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
          {tags.map((t) => (
            <span
              key={t}
              className="tag-pill"
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
            >
              {t}
              <button
                type="button"
                onClick={() => removeTag(t)}
                style={{
                  background: "none",
                  border: "none",
                  color: "inherit",
                  cursor: "pointer",
                  padding: 0,
                  fontSize: "0.875rem",
                  lineHeight: 1,
                  opacity: 0.7,
                }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Custom tag input */}
      <div style={{ display: "flex", gap: 6 }}>
        <input
          aria-label="Add tag"
          className="form-input form-input-sm"
          placeholder="Add tag…"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          style={{ flex: 1 }}
        />
        <button
          type="button"
          className="btn btn-outline"
          style={{ fontSize: "0.875rem", padding: "4px 12px", flexShrink: 0 }}
          onClick={() => { addTag(input); setInput(""); }}
          disabled={!input.trim()}
        >
          Add
        </button>
      </div>
    </div>
  );
}

// ─── Contacts Page ───────────────────────────────────────────────────────────

export default function Contacts() {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");

  // Prefill, for arrivals from the admin Members roster's unidentified marker:
  // it links here as /contacts?pubkey=<pubkey> so the operator can record a
  // name they obtained out of band.
  //
  // Query string rather than router state, for two reasons: it is the
  // convention this app already uses for exactly this (RefillChannel and
  // WithdrawBitcoin take ?amount=, MemberDashboard ?upgrade_capacity=), and
  // unlike router state it survives a
  // reload and a pasted link.
  //
  // ⚠ Pubkey ONLY. Prefilling Name or Notes is out of scope, and prefilling a
  // GUESS at a name would invert the point of the nudge — the operator is
  // being asked to go and find out, not to confirm something already assumed.
  //
  // Lowercased, as the API stores it. Nothing else is rewritten: an invalid
  // prefill is shown as it came, with the reason, and cannot be submitted.
  const [searchParams] = useSearchParams();
  const prefillPubkey = searchParams.get("pubkey")?.trim().toLowerCase() ?? "";

  // Opened automatically when a pubkey arrives — otherwise the operator lands
  // on a collapsed form and the prefill is invisible.
  const [showAddForm, setShowAddForm] = useState(prefillPubkey.length > 0);
  const [editingPubkey, setEditingPubkey] = useState<string | null>(null);
  const [deletingPubkey, setDeletingPubkey] = useState<string | null>(null);
  const [syncResult, setSyncResult] = useState<SyncCounts | null>(null);
  const [syncFailed, setSyncFailed] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [isTreasury, setIsTreasury] = useState(false);

  // Add form state
  const [addPubkey, setAddPubkey] = useState(prefillPubkey);
  const [addName, setAddName] = useState("");
  const [addNotes, setAddNotes] = useState("");
  const [addTags, setAddTags] = useState<string[]>([]);
  const [addError, setAddError] = useState(
    prefillPubkey && !normalizeContactPubkey(prefillPubkey) ? CONTACT_PUBKEY_REFUSAL : "",
  );
  const [addSaving, setAddSaving] = useState(false);

  // Edit form state
  const [editName, setEditName] = useState("");
  const [editNotes, setEditNotes] = useState("");
  const [editTags, setEditTags] = useState<string[]>([]);
  const [editSaving, setEditSaving] = useState(false);
  const [editFailed, setEditFailed] = useState(false);

  const loadContacts = () => {
    api
      .getContacts()
      .then((data) => {
        setContacts(data);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  };

  useEffect(() => {
    loadContacts();
    api.getNode().then((n) => setIsTreasury(n.node_role === "treasury")).catch(() => {});
  }, []);

  const handleSync = () => {
    setSyncing(true);
    setSyncResult(null);
    setSyncFailed(false);
    api
      .syncPeers()
      .then((res) => {
        setSyncResult({
          added: res.added,
          skipped: res.skipped,
          none_announced: res.none_announced,
          not_in_graph: res.not_in_graph,
          failed: res.failed,
        });
        loadContacts();
      })
      .catch(() => setSyncFailed(true))
      .finally(() => setSyncing(false));
  };

  const handleAdd = () => {
    if (!addName.trim()) return;
    // The API's rule, checked first: a refused key shows its reason and makes
    // no request. An empty Node ID is refused the same way.
    const pubkey = normalizeContactPubkey(addPubkey);
    if (!pubkey) {
      setAddError(CONTACT_PUBKEY_REFUSAL);
      return;
    }
    setAddSaving(true);
    setAddError("");
    api
      .createContact({
        pubkey,
        name: addName.trim(),
        notes: addNotes.trim() || undefined,
        tags: addTags.length > 0 ? addTags : undefined,
      })
      .then(() => {
        setShowAddForm(false);
        setAddPubkey("");
        setAddName("");
        setAddNotes("");
        setAddTags([]);
        loadContacts();
      })
      .catch((err: { status?: number; message?: string }) => {
        if (err.status === 409) {
          setAddError("A contact with this pubkey already exists.");
        } else if (err.status === 400 && err.message) {
          // The API's own reason, for a refusal this form did not foresee.
          setAddError(err.message);
        } else {
          setAddError("Failed to create contact.");
        }
      })
      .finally(() => setAddSaving(false));
  };

  const startEdit = (c: Contact) => {
    setEditingPubkey(c.pubkey);
    setEditName(c.name);
    setEditNotes(c.notes || "");
    setEditTags([...c.tags]);
    setEditFailed(false);
  };

  const handleEdit = (pubkey: string) => {
    setEditSaving(true);
    setEditFailed(false);
    api
      .updateContact(pubkey, {
        name: editName.trim(),
        // Also when empty: left out, the old note would stay.
        notes: editNotes.trim(),
        tags: editTags,
      })
      .then(() => {
        setEditingPubkey(null);
        loadContacts();
      })
      .catch(() => setEditFailed(true))
      .finally(() => setEditSaving(false));
  };

  const handleDelete = (pubkey: string) => {
    api
      .deleteContact(pubkey)
      .then(() => {
        setDeletingPubkey(null);
        loadContacts();
      })
      .catch(() => {});
  };

  const filtered = contacts.filter((c) => {
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    return (
      c.name.toLowerCase().includes(q) ||
      c.pubkey.toLowerCase().includes(q) ||
      (c.notes && c.notes.toLowerCase().includes(q)) ||
      c.tags.some((t) => t.toLowerCase().includes(q))
    );
  });

  return (
    <div>
      <div style={{ marginBottom: 24 }}>
        <h1 style={{ marginBottom: 4 }}>Contacts</h1>
        <p className="text-dim" style={{ fontSize: "0.875rem" }}>
          Names for the people you send to and receive from
        </p>
      </div>

      {/* Action bar */}
      <div style={{ display: "flex", gap: 10, marginBottom: 16, flexWrap: "wrap" }}>
        <button className="btn btn-outline" onClick={handleSync} disabled={syncing}>
          {syncing ? "Syncing…" : "Import from my channels"}
        </button>
        <button
          className="btn btn-primary"
          onClick={() => {
            setShowAddForm((v) => !v);
            setAddError("");
          }}
        >
          {showAddForm ? "Cancel" : "+ Add Contact"}
        </button>
      </div>

      {/* Sync result */}
      {syncResult && (
        <div className="alert info" style={{ marginBottom: 16 }}>
          {syncCompleteMessage(syncResult)}
        </div>
      )}

      {syncFailed && (
        <div className="alert warning" role="alert" style={{ marginBottom: 16 }}>
          Couldn't sync your contacts. Try again.
        </div>
      )}

      {/* Search */}
      <input
        aria-label="Search contacts"
        className="form-input"
        placeholder="Search by name, pubkey, notes, or tags…"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        style={{ marginBottom: 16, maxWidth: 480 }}
      />

      {/* Add Contact form */}
      {showAddForm && (
        <div className="panel ops fade-in" style={{ marginBottom: 16 }}>
          <div className="panel-header">
            <span className="panel-title">New Contact</span>
          </div>
          <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <input
              aria-label="Node ID"
              className="form-input form-input-sm"
              placeholder="Node ID (long code starting 02 or 03)"
              value={addPubkey}
              onChange={(e) => setAddPubkey(e.target.value)}
              style={{ fontFamily: "var(--font-id)" }}
            />
            <input
              aria-label="Name"
              className="form-input"
              placeholder="Name"
              value={addName}
              onChange={(e) => setAddName(e.target.value)}
            />
            <textarea
              aria-label="Notes"
              className="form-input"
              placeholder="Notes (optional, max 280 chars)"
              value={addNotes}
              onChange={(e) => setAddNotes(e.target.value.slice(0, 280))}
              rows={2}
              style={{ resize: "vertical" }}
            />
            <TagEditor tags={addTags} onChange={setAddTags} isTreasury={isTreasury} />
            {addError && (
              <div style={{ color: "var(--red)", fontSize: "0.875rem", fontFamily: "var(--mono)" }}>
                {addError}
              </div>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn btn-primary" onClick={handleAdd} disabled={addSaving || !addName.trim()}>
                {addSaving ? "Saving…" : "Save"}
              </button>
              <button className="btn btn-outline" onClick={() => setShowAddForm(false)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Contacts list */}
      {loading ? (
        <div className="panel">
          <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {[100, 80, 90].map((w, i) => (
              <div key={i} className="loading-shimmer" style={{ height: 16, width: `${w}%` }} />
            ))}
          </div>
        </div>
      ) : filtered.length === 0 && contacts.length === 0 ? (
        <div className="panel">
          <div className="empty-state" style={{ padding: "60px 20px" }}>
            <div style={{ marginBottom: 12 }}>No contacts yet.</div>
            <button className="btn btn-primary" onClick={handleSync} disabled={syncing}>
              {syncing ? "Syncing…" : "Import from my channels"}
            </button>
          </div>
        </div>
      ) : filtered.length === 0 ? (
        <div className="panel">
          <div className="empty-state" style={{ padding: "40px 20px" }}>
            No contacts match "{searchQuery}".
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {filtered.map((c) => (
            <ContactCard
              key={c.pubkey}
              contact={c}
              isTreasury={isTreasury}
              isEditing={editingPubkey === c.pubkey}
              isDeleting={deletingPubkey === c.pubkey}
              editName={editName}
              editNotes={editNotes}
              editTags={editTags}
              editSaving={editSaving}
              editFailed={editFailed}
              onEditNameChange={setEditName}
              onEditNotesChange={setEditNotes}
              onEditTagsChange={setEditTags}
              onStartEdit={() => startEdit(c)}
              onSaveEdit={() => handleEdit(c.pubkey)}
              onCancelEdit={() => setEditingPubkey(null)}
              onStartDelete={() => setDeletingPubkey(c.pubkey)}
              onConfirmDelete={() => handleDelete(c.pubkey)}
              onCancelDelete={() => setDeletingPubkey(null)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Contact Card ─────────────────────────────────────────────────────────

function ContactCard({
  contact: c,
  isTreasury,
  isEditing,
  isDeleting,
  editName,
  editNotes,
  editTags,
  editSaving,
  editFailed,
  onEditNameChange,
  onEditNotesChange,
  onEditTagsChange,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onStartDelete,
  onConfirmDelete,
  onCancelDelete,
}: {
  contact: Contact;
  isTreasury: boolean;
  isEditing: boolean;
  isDeleting: boolean;
  editName: string;
  editNotes: string;
  editTags: string[];
  editSaving: boolean;
  editFailed: boolean;
  onEditNameChange: (v: string) => void;
  onEditNotesChange: (v: string) => void;
  onEditTagsChange: (v: string[]) => void;
  onStartEdit: () => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onStartDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
}) {
  const [showChannels, setShowChannels] = useState(false);
  const laneTag = c.tags.find((t) => LANE_PURPOSE_TAGS.includes(t.toLowerCase()));

  if (isEditing) {
    return (
      <div className="panel ops fade-in">
        <div className="panel-header">
          <span className="panel-title">Editing</span>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ fontFamily: "var(--font-id)", fontSize: "0.875rem", color: "var(--text-3)" }}>
            {c.pubkey}
          </div>
          <input
            aria-label="Name"
            className="form-input"
            placeholder="Name"
            value={editName}
            onChange={(e) => onEditNameChange(e.target.value)}
          />
          <textarea
            aria-label="Notes"
            className="form-input"
            placeholder="Notes"
            value={editNotes}
            onChange={(e) => onEditNotesChange(e.target.value.slice(0, 280))}
            rows={2}
            style={{ resize: "vertical" }}
          />
          <TagEditor tags={editTags} onChange={onEditTagsChange} isTreasury={isTreasury} />
          {editFailed && <div className="alert warning" role="alert">Couldn't save your contact. Try again.</div>}
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-primary" onClick={onSaveEdit} disabled={editSaving || !editName.trim()}>
              {editSaving ? "Saving…" : "Save"}
            </button>
            <button className="btn btn-outline" onClick={onCancelEdit}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="panel fade-in">
      <div className="panel-body" style={{ padding: "12px 16px" }}>
        {/* Header row */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 4 }}>
          <span style={{ color: "var(--text)", fontWeight: 600 }}>{c.name}</span>
          <span className="td-mono ident" style={{ color: "var(--text-3)", fontSize: "0.875rem" }}>
            {truncPubkey(c.pubkey)}
          </span>
          {c.source === "auto" && <span className="badge badge-muted">auto</span>}
          <div style={{ flex: 1 }} />
          <button
            className="btn btn-ghost"
            onClick={onStartEdit}
            style={{ padding: "4px 8px", fontSize: "0.875rem" }}
          >
            edit
          </button>
          <button
            className="btn btn-ghost"
            onClick={onStartDelete}
            style={{ padding: "4px 8px", fontSize: "0.875rem", color: "var(--red)" }}
          >
            delete
          </button>
        </div>

        {/* Notes */}
        {c.notes && (
          <div style={{ color: "var(--text-3)", fontSize: "0.875rem", marginBottom: 6 }}>
            {c.notes}
          </div>
        )}

        {/* Tags */}
        {c.tags.length > 0 && (
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 8 }}>
            {c.tags.map((t) => {
              const isLane = t === "merchant" || t === "farmer";
              return (
                <span
                  key={t}
                  className="tag-pill"
                  style={isLane ? {
                    background: t === "merchant" ? "rgba(251, 191, 36, 0.15)" : "rgba(34, 197, 94, 0.15)",
                    color: t === "merchant" ? "var(--text)" : "var(--green)",
                    fontWeight: 600,
                  } : undefined}
                >
                  {isLane ? (t === "merchant" ? "↗ " : "↙ ") : ""}{t}
                </span>
              );
            })}
          </div>
        )}

        {/* Delete confirmation */}
        {isDeleting && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              marginBottom: 8,
              padding: "8px 12px",
              background: "var(--bg-1)",
              borderRadius: "var(--radius)",
            }}
          >
            <span style={{ fontSize: "0.875rem", color: "var(--red)" }}>
              Delete this contact?{laneTag && ` Its ${laneTag} tag goes too. Importing the contact again won't bring the tag back.`}
            </span>
            <button className="btn btn-primary" onClick={onConfirmDelete} style={{ background: "var(--red)", padding: "4px 12px" }}>
              Confirm
            </button>
            <button className="btn btn-outline" onClick={onCancelDelete} style={{ padding: "4px 12px" }}>
              Cancel
            </button>
          </div>
        )}

        {/* Channels */}
        {c.channels.length > 0 ? (
          <div>
            <button
              onClick={() => setShowChannels((v) => !v)}
              style={{
                background: "none",
                border: "none",
                color: "var(--text-3)",
                fontFamily: "var(--mono)",
                fontSize: "0.875rem",
                cursor: "pointer",
                padding: 0,
              }}
            >
              {showChannels ? "▾" : "▸"} {c.channels.length} channel{c.channels.length > 1 ? "s" : ""}
            </button>
            {showChannels && (
              <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                {c.channels.map((ch) => (
                  <ChannelRow key={ch.channel_id} ch={ch} />
                ))}
              </div>
            )}
          </div>
        ) : (
          <div style={{ color: "var(--text-3)", fontSize: "0.875rem", fontFamily: "var(--mono)" }}>
            No active channels
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Channel Row with balance bar ─────────────────────────────────────────

function ChannelRow({
  ch,
}: {
  ch: { channel_id: string; capacity_sats: number; local_sats: number; remote_sats: number; is_active: boolean };
}) {
  const localPct = ch.capacity_sats > 0 ? (ch.local_sats / ch.capacity_sats) * 100 : 0;

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        fontSize: "0.875rem",
        fontFamily: "var(--mono)",
        flexWrap: "wrap",
      }}
    >
      <span className="ident" style={{ color: "var(--text-3)", minWidth: 110 }}>
        {ch.channel_id.slice(0, 12)}…
      </span>
      <span className={ch.is_active ? "badge badge-green" : "badge badge-muted"}>
        {ch.is_active ? "active" : "inactive"}
      </span>
      <span style={{ color: "var(--text-2)" }}>{fmtSats(ch.capacity_sats)}</span>
      {/* Balance bar */}
      <div
        style={{
          flex: 1,
          minWidth: 80,
          height: 6,
          borderRadius: 3,
          background: "var(--bg-1)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            width: `${localPct}%`,
            height: "100%",
            borderRadius: 3,
            background: "var(--amber)",
          }}
        />
      </div>
      <span style={{ color: "var(--text-3)", fontSize: "0.875rem" }}>
        {fmtSats(ch.local_sats)} / {fmtSats(ch.remote_sats)}
      </span>
    </div>
  );
}
