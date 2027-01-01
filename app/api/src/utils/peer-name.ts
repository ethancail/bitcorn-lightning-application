import { db } from "../db";
import { classifyNodeLookup } from "../profile/publicAliasOutcome";
import { contactsByPubkey, findContactByPubkey, type ContactRow } from "./contact-pubkey";

/**
 * One name for a peer, where only one fits (Ethan, 2026-12-28): the operator's
 * own label, then the name the member set, then the one their node announces.
 * SQLite only: the treasury's alerts, polled every 60s, use it, so it never makes
 * a live gossip lookup. On a member's node the last two stores are empty.
 *
 * A contact that sync-peers imported and nobody has renamed since isn't a label:
 * its name is what the node announced on that day, so it comes last.
 *
 * classifyNodeLookup is reused for the contact's name because older sync-peers
 * runs stored pubkey-derived placeholders in contacts.name, and nothing has
 * rewritten them. The other two stores key on the lowercased pubkey.
 *
 * A member's node chooses the last two, and one name goes to the operator's
 * terminal (cli/count-payment.ts): control and direction characters, which could
 * rewrite the line around it, are taken out.
 */
function oneName(
  pubkey: string,
  contact: ContactRow | undefined,
  memberSet: string | undefined,
  publicAlias: string | undefined,
): string | undefined {
  const lookup = contact && classifyNodeLookup(pubkey, { ok: true, alias: contact.name });
  const contactName = lookup?.outcome === "alias" ? lookup.alias : undefined;
  const isLabel = contact !== undefined && (contact.source === "manual" || contact.updated_at > contact.created_at);
  for (const name of [isLabel ? contactName : undefined, memberSet, publicAlias, contactName]) {
    const clean = name?.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "").trim();
    if (clean) return clean;
  }
  return undefined;
}

const MEMBER_SET = "SELECT pubkey, name FROM member_private_name";
const PUBLIC = "SELECT pubkey, alias AS name FROM peer_public_alias WHERE outcome = 'alias'";

/** The one name this node holds for a peer, or undefined when it holds none. */
export function knownPeerName(pubkey: string): string | undefined {
  const key = pubkey.toLowerCase();
  const read = (sql: string) => (db.prepare(`SELECT name FROM (${sql}) WHERE pubkey = ?`).get(key) as { name: string } | undefined)?.name;
  return oneName(pubkey, findContactByPubkey(pubkey), read(MEMBER_SET), read(PUBLIC));
}

/** The same for every peer that has one, by lowercase pubkey. */
export function knownPeerNames(): Map<string, string> {
  const read = (sql: string) =>
    new Map((db.prepare(sql).all() as Array<{ pubkey: string; name: string }>).map((r) => [r.pubkey, r.name]));
  const [contacts, memberSet, publicAlias] = [contactsByPubkey(), read(MEMBER_SET), read(PUBLIC)];
  const names = new Map<string, string>();
  for (const key of new Set([...contacts.keys(), ...memberSet.keys(), ...publicAlias.keys()])) {
    const name = oneName(key, contacts.get(key), memberSet.get(key), publicAlias.get(key));
    if (name) names.set(key, name);
  }
  return names;
}

/** A channel peer's name, or the start of its pubkey. */
export function channelPeerName(pubkey: string): string {
  return knownPeerName(pubkey) ?? pubkey.slice(0, 16);
}
