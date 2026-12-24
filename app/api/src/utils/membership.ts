/**
 * Membership enforcement utilities
 * Ensures only active members can perform network operations
 */

const NOT_A_MEMBER = "Node is not authorized to participate in Bitcorn network";

/**
 * Asserts that the node is an active member of the Bitcorn network
 * @param status - The membership status string from the database
 * @throws Error if the node is not an active member
 */
export function assertActiveMember(status: string) {
  if (status !== "active_member") {
    throw new Error(NOT_A_MEMBER);
  }
}

/** True for assertActiveMember's refusal: a route answers it 403, not 500. The
 *  whole sentence, so a Loop or LND fault that says "authorized" is not one. */
export function isMembershipRefusal(err: unknown): boolean {
  return err instanceof Error && err.message === NOT_A_MEMBER;
}
