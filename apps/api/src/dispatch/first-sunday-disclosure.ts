import type { CurrentPurposeGrant } from "../../../../packages/domain/auth/src/current-purpose.ts";
import type { SyntheticSourceScope, VerifiedLocalSyntheticRuntime } from "../../../../packages/db/src/local-synthetic-runtime.ts";
import type { ReadAssignmentTiming } from "../../../../packages/domain/dispatch/src/assignment-timing.ts";
import { deriveContactScopeRevisions, type ContactScopeRevisionFacts } from "../../../../packages/domain/dispatch/src/contact-scope-revision.ts";
import type { PublicationDisplaySource } from "../../../../packages/domain/dispatch/src/recipient-effects.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { contactGrantExpiresAt, createSqlStoredProducerConfiguration, type QualifiedProducerConfigurationSelection } from "./stored-source-config.ts";
import { readFirstSundayCoverage, type FirstSundayCoverage } from "./first-sunday-coverage.ts";

type ContactRow = Record<string,unknown> & Pick<ContactScopeRevisionFacts,
  "subject"|"driverMembership"|"ownerMembership"|"contact"|"guardians"|"households">;
const DIRECT_SQL = `SELECT jsonb_build_object('personId',p.person_id,'givenName',p.given_name,'birthDate',p.birth_date::text,
    'accountState',p.account_state,'revision',p.revision::text) AS subject,
  jsonb_build_object('personId',dm.person_id,'revision',dm.revision::text,'capabilities',dm.capabilities) AS "driverMembership",
  jsonb_build_object('personId',om.person_id,'revision',om.revision::text,'capabilities',om.capabilities) AS "ownerMembership",
  jsonb_build_object('contactId',c.contact_id,'personId',c.person_id,'revision',c.revision::text,'value',c.value,
    'state',c.state,'signIn',c.sign_in,'createdAt',c.created_at::text) AS contact,
  ARRAY(SELECT jsonb_build_object('linkId',g.link_id,'adultId',g.adult_id,'minorId',g.minor_id,'state',g.state,
    'acceptedAt',g.accepted_at::text,'endedAt',g.ended_at::text) FROM guardian_link g
    WHERE g.tenant_id=a.tenant_id AND g.minor_id=p.person_id ORDER BY g.link_id) AS guardians,
  ARRAY(SELECT jsonb_build_object('personId',hm.person_id,'householdId',hm.household_id,'joinedOn',hm.joined_on::text,
    'leftOn',hm.left_on::text,'householdRevision',h.revision::text) FROM household_member hm
    JOIN household h USING(tenant_id,household_id) WHERE hm.tenant_id=a.tenant_id AND hm.person_id IN(p.person_id,dm.person_id)
    ORDER BY hm.person_id,h.household_id) AS households
  FROM dispatch_plan plan JOIN occurrence o USING(tenant_id,occurrence_id)
  JOIN dispatch_route r USING(tenant_id,occurrence_id,plan_id)
  JOIN dispatch_assignment_leg a ON a.tenant_id=r.tenant_id AND a.occurrence_id=r.occurrence_id AND a.route_id=r.route_id
  JOIN dispatch_assignment_person ap ON ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id AND ap.active
  JOIN people_profile p ON p.tenant_id=ap.tenant_id AND p.person_id=ap.person_id
  JOIN membership dm ON dm.tenant_id=r.tenant_id AND dm.person_id=r.driver_person_id
  JOIN membership om ON om.tenant_id=p.tenant_id AND om.person_id=p.person_id
  JOIN contact_point c ON c.tenant_id=p.tenant_id AND c.person_id=p.person_id AND c.contact_id=$10
    AND c.kind='phone' AND c.state='verified' AND c.retired_at IS NULL
  WHERE plan.tenant_id=$1 AND plan.occurrence_id=$2 AND plan.plan_id=$3 AND plan.proposal_id=$4 AND plan.published_by=$5
    AND o.publication_revision=1 AND plan.plan_revision=1 AND o.revision=$12 AND o.input_version=$13
    AND a.assignment_id=$6 AND a.route_id=$7 AND a.request_id=$8 AND a.active AND a.direction='outbound'
    AND r.direction=a.direction AND r.offer_id=$14 AND r.driver_person_id=$9 AND p.person_id=$11
    AND a.timing_revoked_at IS NULL AND a.promised_leg_end_at IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM dispatch_assignment_leg x WHERE x.tenant_id=a.tenant_id
      AND x.occurrence_id=a.occurrence_id AND x.active AND x.assignment_id<>a.assignment_id)
    AND NOT EXISTS(SELECT 1 FROM dispatch_assignment_person x WHERE x.tenant_id=a.tenant_id
      AND x.assignment_id=a.assignment_id AND x.active AND x.person_id<>p.person_id)
  `;

export function createFirstSundayDisclosure(planId: string, source: Readonly<SyntheticSourceScope>,
  selected: Readonly<FirstSundayCoverage>, config: Readonly<QualifiedProducerConfigurationSelection>,
  seal: VerifiedLocalSyntheticRuntime, timing: ReadAssignmentTiming,
  currentGrant: (tx: PublicationTx) => Promise<Readonly<CurrentPurposeGrant> | null>): PublicationDisplaySource["disclosure"] {
  return async (tx, plan, assignments) => {
    const scope = {tenantId:plan.tenantId,occurrenceId:plan.occurrenceId,inputVersion:plan.revisions.input};
    const grant = await currentGrant(tx);
    if (!grant || grant.purpose!=="publish-plan" || grant.principalId!==plan.actorId || grant.tenantId!==scope.tenantId
      || grant.occurrenceId!==scope.occurrenceId || plan.revisions.plan!=="0") { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check disclosure-54"); return null; }
    const coverage = await readFirstSundayCoverage(tx,scope,plan.actorId,selected,source,1);
    if (!coverage) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check disclosure-56"); return null; }
    if (!assignments.length) return [];
    const a = assignments[0]!;
    if (assignments.length!==1 || a.requestId!==selected.requestId || a.direction!=="outbound" || a.driverId!==selected.driverId
      || a.personIds.length!==1 || a.personIds[0]!==selected.riderId || coverage.relationships.blocks.length) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check disclosure-60"); return null; }
    if (coverage.contactId===null) return [];
    const configuration = await createSqlStoredProducerConfiguration(tx,config,{localSyntheticContext:seal})(tx,
      {...scope,actorId:plan.actorId,occurrenceRevision:plan.revisions.occurrence,policyRevision:plan.revisions.policy,
        configRevision:plan.revisions.config},grant);
    if (!configuration) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check disclosure-65"); return null; }
    const promises = await timing(tx,plan,planId,assignments);
    if (promises?.length!==1 || promises[0]?.assignmentId!==a.assignmentId) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check disclosure-67"); return null; }
    const expiresAt = contactGrantExpiresAt(configuration,promises);
    if (!expiresAt) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check disclosure-69"); return null; }
    const rows = await tx.query<ContactRow>(DIRECT_SQL,[scope.tenantId,scope.occurrenceId,planId,plan.proposalId,plan.actorId,
      a.assignmentId,a.routeId,a.requestId,a.driverId,coverage.contactId,selected.riderId,plan.revisions.occurrence,scope.inputVersion,selected.offerId]);
    const facts = rows[0];
    if (rows.length!==1 || facts?.subject.personId!==selected.riderId || facts.contact.contactId!==coverage.contactId) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check disclosure-73"); return null; }
    const revisions = deriveContactScopeRevisions({...facts,tenantId:scope.tenantId,occurrenceId:scope.occurrenceId,
      occurrenceRevision:plan.revisions.occurrence,planId,planRevision:"1",assignmentId:a.assignmentId,driverPersonId:a.driverId,
      onDate:coverage.serviceDate,routeKind:"direct",owner:facts.subject,acceptedLeader:null,
      configurationIdentity:canonicalDigest({configurationRevision:configuration.configurationRevision,
        contactPolicyDigest:configuration.contactPolicyDigest,configRevision:plan.revisions.config})});
    if (!revisions) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check disclosure-79"); return null; }
    return [{assignmentId:a.assignmentId,subjectPersonId:selected.riderId,driverPersonId:a.driverId,expiresAt,
      contactRevision:revisions.contactRevision,authorityRevision:revisions.authorityRevision}];
  };
}
