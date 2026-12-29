/**
 * Membership enforcement utilities
 * Ensures only active members can perform network operations
 */

/**
 * What the refusal says. The status is what the last sync round saw at LND, and a round can
 * see the channel gone, or LND still catching up, because LND is stopping or starting (Polar
 * gate, 2026-12-29). So the words are true then, and for a node that has no channel at all.
 */
const NOT_CONNECTED = "Nothing was sent: your node isn't connected to BitCorn right now. If it has just started, try again in a few minutes.";
const CATCHING_UP = "Nothing was sent: your node is still catching up with the Bitcoin network. Try again in a few minutes.";

class MembershipRefusal extends Error {}

/**
 * Asserts that the node is an active member of the Bitcorn network
 * @param status - The membership status string from the database
 * @throws Error if the node is not an active member
 */
export function assertActiveMember(status: string) {
  if (status !== "active_member") {
    throw new MembershipRefusal(status === "unsynced" ? CATCHING_UP : NOT_CONNECTED);
  }
}

/** True for assertActiveMember's refusal: a route answers it 403, not 500. */
export function isMembershipRefusal(err: unknown): boolean {
  return err instanceof MembershipRefusal;
}
