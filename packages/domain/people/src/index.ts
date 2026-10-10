// Postgres-backed WP-02 people domain (attempt 2).
export { PLACEHOLDER_COMMAND_RUNNER, runCommand } from "./command.ts";
export type { CommandOutcome } from "./command.ts";
export { ageOn, assertIsoDate, localDate } from "./dates.ts";
export type { IsoDate } from "./dates.ts";
export {
  answerGuardianProposal,
  attestParent,
  endGuardianLink,
  isOwnChild,
  parentRecord,
  proposeGuardian,
  setGuardianNotices,
} from "./guardian.ts";
export type { ParentRecord } from "./guardian.ts";
export {
  ADULTS_ACT_FOR_OTHERS,
  FACT_QUESTIONS,
  FACT_REASON,
  addHouseholdPerson,
  ensureHousehold,
  insertPerson,
  isAdultOn,
  mayManage,
  mayRequestFor,
  partyHold,
  travelerFacts,
  updateFacts,
} from "./household.ts";
export type { FactPatch, TravelerFacts, TravelerInput } from "./household.ts";
export {
  UNDO_DAYS,
  answerIdentityLink,
  confirmIdentityLink,
  detectDuplicates,
  proposeIdentityLink,
  recordLinkCandidate,
  undoIdentityLink,
} from "./identity.ts";
export {
  ASK_COORDINATOR,
  ENTRY_NEEDS_COORDINATOR,
  JOIN_CODE_LIMIT_PER_HOUR,
  PARTICIPATION_NOTICE,
  WAITING_FOR_APPROVAL,
  arrangementActive,
  beginMembership,
  decideJoinRequest,
  driverAskReady,
  entryForPreparer,
  joinStatus,
  noPhoneHelpForLink,
  pendingJoinRequests,
  prepareEntry,
  recordNoPhoneArrangement,
  requestNoPhoneEntry,
  setJoinCode,
  submitJoinCode,
  viewPerson,
} from "./entry.ts";
export type { JoinState, MembershipBasis, Roles } from "./entry.ts";
export {
  INVITATION_DAYS,
  consumeInvitation,
  createInvitation,
  inviteTeen,
  openInvitation,
  revokeInvitation,
  subjectAgeToday,
} from "./invitation.ts";
export type { InvitationPurpose, OpenedInvitation } from "./invitation.ts";
export { UNUSABLE_LINK, acceptHouseholdLink, leaveHousehold, offerHouseholdLink, tokenDigest } from "./links.ts";
export { DRIVERS_18, driverEligibility, guardiansTold, requestGate, signInOptions, teenHome } from "./teen.ts";
export {
  MESSAGE_LANGUAGES,
  PICK_MESSAGE_LANGUAGE,
  SPOKEN_LANGUAGE_NOTE,
  SPOKEN_LEVELS,
  isMessageLanguage,
  readLanguages,
  saveLanguages,
} from "./languages.ts";
export type { LanguageProfile, SpokenLevel } from "./languages.ts";
export {
  CAPABILITY,
  currentHouseholdId,
  has,
  householdAdults,
  liveGuardianLink,
  loadProfile,
  loadProfiles,
  readsRoster,
  shareHousehold,
  wardToday,
} from "./records.ts";
export type { CarSeatNeed, MessageLanguage, Profile, Sex } from "./records.ts";
export { must, ok, refuse } from "./result.ts";
export type { Ok, Refusal, RefusalFamily, Result } from "./result.ts";

// PLACEHOLDER seats-d02-account-store: the T1 in-memory rule set. Still imported by the T1 web and
// API view functions until slices B and C replace them; it is not used by any attempt-2 module.
export { Directory, fail } from "./directory.ts";
export { PLACEHOLDER_ACCOUNT_HOUSEHOLD, PlaceholderAccountHouseholdStore } from "./placeholders.ts";
export type {
  Clock as PlaceholderClock,
  Failure,
  NeutralReply,
  PersonId,
  Seat,
  SinkEvent,
  Success,
} from "./directory.ts";
