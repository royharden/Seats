// WP-02 claim, activation, joining and number change on the integrated foundation (attempt 2,
// ruling decisions.T2-009). Signing in and out is the foundation's (Better Auth); nothing here signs in.
export { TEEN_AGE_ONLY, activate } from "./activation.ts";
export { ADULTS_ONLY, NUMBER_TAKEN, OTHER_NUMBER, joinFromApprovedRequest, joinFromInvitation } from "./join.ts";
export {
  NOT_CLAIMABLE,
  SAME_NUMBER,
  SIGN_IN_FIRST,
  claimRecord,
  claimableRecords,
  confirmNumberChange,
  linkIdentity,
  personalLinkView,
  verifiedPhone,
} from "./claim.ts";
export type { ClaimableRecord, Claimed, SessionIdentity } from "./claim.ts";
