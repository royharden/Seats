// WP-02 claim, activation, joining and number change on the integrated foundation (attempt 2,
// design decision T2-009). Signing in and out is the foundation's (Better Auth); nothing here signs in.
export { authorizeCurrentPurpose, recheckCurrentPurpose, liveServerSession, CurrentAuthorityUnavailableError } from "./current-purpose.ts";
export type { MemberPurpose, PurposeScope, CurrentPurposeGrant, PurposeAuthorization, ServerSessionIdentity } from "./current-purpose.ts";
export { prepareAccountEntry, accountEntryResponse } from "./account-entry.ts";
export type { AccountEntryFlow, AccountEntryIntent } from "./account-entry.ts";
export { mergeCanonicalIdentityLink } from "./canonical-merge.ts";
export { grantOccurrenceAudience, revokeOccurrenceAudience } from "./occurrence-audience.ts";
export { TEEN_AGE_ONLY, activate } from "./activation.ts";
export { ADULTS_ONLY, NUMBER_TAKEN, OTHER_NUMBER, joinFromApprovedRequest, joinFromInvitation, ownJoinRequest } from "./join.ts";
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
export { authorizeCurrentPolicyPurpose, recheckCurrentPolicyPurpose, normalizePolicyPurposeScope } from "./policy-purpose.ts";
export type { PolicyPurpose, PolicyPurposeScope, CurrentPolicyPurposeGrant, PolicyPurposeAuthorization } from "./policy-purpose.ts";
