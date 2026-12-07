export function isCleanupEligibleState(state: string): boolean {
  return state === "ALL_ACCEPTED" || state === "SETTLED_WITH_FAILURE";
}
