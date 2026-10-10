// Postgres-backed WP-02 text consent and notice planning (attempt 2).
export {
  consentRecordFor,
  consentRoster,
  correctRecordNumber,
  disputeVerbalOk,
  enqueueAssignmentNotices,
  giveWebConsent,
  guardianNoticeLine,
  householdLine,
  planNotices,
  recordReplyYes,
  recordStop,
  recordVerbalOk,
  renderLanguage,
  requestConsentPrompt,
  setHouseholdNotices,
  textPhone,
} from "./text-consent.ts";
export type { PlannedRecipient, PromptTrigger, RecipientStatus, TextPhone } from "./text-consent.ts";

// PLACEHOLDER seats-d02-text-sink: T1 in-memory notice log, still used by the T1 view functions.
export { publishHouseholdNotices } from "./consent.ts";
export type { NoticePlan } from "./consent.ts";
export { PLACEHOLDER_TEXT_SINK, PlaceholderTextSink } from "./placeholders.ts";
