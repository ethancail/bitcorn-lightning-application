// The member dashboard's one quiet line about their own node: Lightning's
// version, whether it is up to date with the chain, and when it was last read. The warnings
// stay where they are; this is only the look they had no place for.

import { ageLabel } from "./freshness";
import type { MemberStats, NodeInfo } from "../api/client";

/** Null while there is nothing to say: still loading, or never read. */
export function nodeLine(health: MemberStats["node_health"] | undefined, nowMs: number): string | null {
  if (health?.read.updated_at_ms == null) return null;
  const parts = [`Lightning ${health.lnd_version ?? ""}`.trim()];
  // An old reading says nothing about now, so it is only dated.
  const now = health.read.staleness === "fresh";
  if (now) parts.push(health.synced_to_chain ? "up to date with the bitcoin network" : "still catching up with the bitcoin network");
  parts.push(`${now ? "read" : "last read"} ${ageLabel(health.read.updated_at_ms, nowMs)}`);
  return parts.join(" · ");
}

/** The node's record is written at every sync, about every 15 seconds; older than this, it says nothing about now. */
export const NODE_READ_OLD_MS = 10 * 60_000;

/** The bar's word for the node. Nothing stays "Synced" on an old reading. */
export function nodeState(node: Pick<NodeInfo, "synced_to_chain" | "updated_at">, nowMs: number): string {
  if (node.updated_at != null && nowMs - node.updated_at > NODE_READ_OLD_MS) return `Last read ${ageLabel(node.updated_at, nowMs)}`;
  if (node.synced_to_chain) return "Synced";
  // Not there at all: the node hasn't been read yet, so nothing is known of its progress.
  return node.synced_to_chain === 0 ? CATCHING_UP : "Not synced";
}

const CATCHING_UP = "Your node is catching up";

/** Whether the node is known to be catching up right now. */
export const isCatchingUp = (node: Parameters<typeof nodeState>[0] | null, nowMs: number): boolean =>
  node !== null && nodeState(node, nowMs) === CATCHING_UP;
