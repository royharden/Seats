// Postgres-backed WP-02 sign-in, claim and number change (attempt 2).
export { TEEN_AGE_ONLY, completeActivation, startActivation } from "./activation.ts";
export { ADULTS_ONLY, NUMBER_TAKEN, completeApprovedJoin, completeInvitedJoin, startApprovedJoin, startInvitedJoin } from "./join.ts";
export {
  NEUTRAL_CODE_FAILURE,
  NEUTRAL_SIGN_IN,
  SHARED_NUMBER,
  abandonNumberChange,
  beginNumberChange,
  confirmNumberChange,
  createSession,
  personalLinkView,
  requestSignInCode,
  verifySignIn,
} from "./sign-in.ts";
export type { Issued, SignedIn } from "./sign-in.ts";
export { FakeVerifySink, PLACEHOLDER_VERIFY_ADAPTER, codeHash, newCode } from "./verify.ts";
export type { CodeDelivery, VerifyPort } from "./verify.ts";

// PLACEHOLDER seats-d02-session: T1 in-memory device session, still used by the T1 view functions.
export { changeNumber, requestSignIn, signInOnSharedPhone } from "./contacts.ts";
export { PLACEHOLDER_SESSION, PlaceholderSession } from "./placeholders.ts";
