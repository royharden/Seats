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
  planNoticesFromFacts,
  recordReplyYes,
  recordStop,
  recordVerbalOk,
  recipientStatus,
  renderLanguage,
  requestConsentPrompt,
  setHouseholdNotices,
  textConsentFor,
  textPhone,
  usableContact,
} from "./text-consent.ts";
export type { PlannedRecipient, PromptTrigger, RecipientStatus, TextConsentState, TextPhone, UsableContact } from "./text-consent.ts";
export type { NoticePlanningFacts, NoticeProfileFacts, NoticeRecipientScope, NoticeSubjectFacts, NoticeTextFacts } from "./text-consent.ts";
export { assignmentNoticeEligibility, MAX_CURRENT_NOTICE_PLAN_ROWS, MAX_NOTICE_ABOUT_IDS } from "./assignment-notice-eligibility.ts";
export type {
  AssignmentNoticeEligibility,
  AssignmentNoticeHoldReason,
  AssignmentNoticeRequest,
  CurrentAssignmentNoticePlan,
  CurrentAssignmentNoticeReadPort,
} from "./assignment-notice-eligibility.ts";
export { requireMessagingPurpose, readCurrentMessagingRecipient, MessagingAuthorityUnavailableError } from "./current-worker-recipient.ts";
export type { MessagingPurposeInput, MessagingPurposeGrant } from "./current-worker-recipient.ts";
