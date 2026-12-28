import { db } from "../db";
import { classifyNodeLookup } from "../profile/publicAliasOutcome";
import { findContactByPubkey } from "./contact-pubkey";

/**
 * The best name this node holds for a channel peer. SQLite only: the treasury's
 * alerts, polled every 60s, use it, so it never makes a live gossip lookup.
 *
 * classifyNodeLookup is reused for the contact's name because older sync-peers
 * runs stored pubkey-derived placeholders in contacts.name, and nothing has
 * rewritten them. The other two stores key on the lowercased pubkey.
 */
export function channelPeerName(pubkey: string): string {
  const contact = findContactByPubkey(pubkey);
  if (contact) {
    const lookup = classifyNodeLookup(pubkey, { ok: true, alias: contact.name });
    if (lookup.outcome === "alias") return lookup.alias;
  }
  const key = pubkey.toLowerCase();
  const privateName = db
    .prepare(`SELECT name FROM member_private_name WHERE pubkey = ?`)
    .get(key) as { name: string } | undefined;
  if (privateName) return privateName.name;
  const publicAlias = db
    .prepare(`SELECT alias FROM peer_public_alias WHERE pubkey = ? AND outcome = 'alias'`)
    .get(key) as { alias: string } | undefined;
  if (publicAlias) return publicAlias.alias;
  return pubkey.slice(0, 16);
}
