/** Server-only current source evidence contract, NOT authority or stored allow.
 * D48 evaluates actual current facts; D45 binds distinct original-request producer
 * purpose versus exact worker lease/source RPC in the SAME Tx. No default port.
 * D51 must invoke/recheck the genuine reader in each current read, never cache a
 * serialized/copied evidence object as permission. Missing input/evidence holds. */
import type { PublicationTx, PersistedAssignment } from "./publication-sql.ts";
export interface PublishedEligibilitySelection {
  tenantId:string;occurrenceId:string;occurrenceRevision:string;planId:string;planRevision:string;
  /** Present only after real publication, bound to actual worker job source.
   * Producer before outbox uses its newly stored plan and current session purpose. */
  sourceOutboxId?:string;
  recipientPersonId:string;recipientAudience:"driver"|"requester";
  direction:"outbound"|"return";
  aboutPersonIds:readonly string[];displayedSubjectIds:readonly string[];
  assignments:readonly (PersistedAssignment & {timingProjectionRevision:string})[];
}
export interface CurrentContactScopeEvidence {
  assignmentId:string;subjectPersonId:string;driverPersonId:string;
  routeKind:"direct"|"guardian"|"leader";
  contactOwnerPersonId:string;contactId:string;contactRevision:string;authorityRevision:string;
  sourceRef:string;sourceRevision:string;
  effectiveFrom:string;effectiveTo:string;revokedAt:null;
}
export interface CurrentPublishedEligibilityEvidence {
  kind:"current_published_source_evidence";
  /** Factory mode is bound by actual canonical entry, never a client selector. */
  entry:"producer-session"|"worker-lease";
  selectionDigest:string;authorityRevision:string;authoritySourceRef:string;
  tenantId:string;occurrenceId:string;occurrenceRevision:string;planId:string;planRevision:string;
  inputVersion:string;progressVersion:string;policyRevision:string;configRevision:string;matrixRevision:string;matrixDigest:string;
  /** Current full policy + source/time/global custody observations, not reused
   * stored validation flags. Only exact scoped IDs/revisions leave the reader. */
  assignmentEvidence:readonly {assignmentId:string;routeId:string;driverId:string;direction:"outbound"|"return";
    factRevision:string;relationshipRevision:string;custodyRevision:string;timingProjectionRevision:string}[];
  /** Current subject-to-driver contact choice/guardian/leader scope, not SMS
   * consent and never a raw phone/address. Missing exact triple cannot grant. */
  contactScopes:readonly CurrentContactScopeEvidence[];
  observedAt:string;
}
export type ReadCurrentPublishedEligibility = (tx:PublicationTx, selection:PublishedEligibilitySelection)
  =>Promise<CurrentPublishedEligibilityEvidence|null>;
