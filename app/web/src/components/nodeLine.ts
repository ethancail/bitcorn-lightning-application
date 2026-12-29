// The member dashboard's one quiet line about their own node: Lightning's
// version, whether it is up to date with the chain, and when it was last read. The warnings
// stay where they are; this is only the look they had no place for.

import { ageLabel } from "./freshness";
import type { MemberStats } from "../api/client";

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
