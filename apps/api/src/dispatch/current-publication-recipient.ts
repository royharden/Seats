/** Current selected-recipient facts for an ORIGINAL publication producer.
 * Read only, on the caller's actual held Tx. The caller must retain the common
 * all-writer/authority locks through use/commit. Session expiry bounds this
 * locked observation, not future contact validity or permission to send.
 * Missing source data is unavailable; neither old notices nor DTOs prove it.
 */
import type { FastifyRequest } from "fastify";
import type { RouteDeps } from "../platform/session.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { PublicationUnavailable, type SundayKey } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import { planNoticesFromFacts, textPhone, type NoticePlanningFacts, type NoticeProfileFacts,
  type NoticeSubjectFacts, type TextConsentState } from "../../../../packages/domain/consent/src/text-consent.ts";
import type { IsoDate } from "@seats/people";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { createOriginalRequestProducerAuthority } from "./producer-authority.ts";
import { readCurrentDatabaseClock } from "./current-database-clock.ts";
import { PUBLICATION_CHANGE_CONTEXT_SQL, type CurrentPublicationRecipientSource,
  type PublicationChangeSelection } from "./publication-change-source.ts";

type Row = Record<string, unknown>;
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const positive = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v));
const natural = (v: unknown): v is string => v === "0" || positive(v);
const instant = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const object = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(uuid) && new Set(v).size === v.length;
const sameIds = (a: readonly string[], b: readonly string[]) => canonicalDigest([...a].sort()) === canonicalDigest([...b].sort());
const withoutClock = (rows: readonly Row[]) => rows.map(({ database_now: _clock, ...r }) => r);

/** No recipient/subject predicate can hide an extra person in an assignment.
 * LEFT joins make missing rider-leg source visible rather than dropping it. */
export const CURRENT_PUBLICATION_RECIPIENT_SCOPE_SQL = `/* dispatch:current-recipient-scope */
 SELECT a.tenant_id::text,a.occurrence_id::text,a.assignment_id::text,a.request_id::text,a.route_id::text,
 a.active,a.direction,a.request_version::text,ap.person_id::text,ap.active AS person_active,
 rr.active AS rider_active,l.intent,l.state AS leg_state,req.version::text AS current_request_version,
 r.plan_id::text,r.driver_person_id::text,p.plan_revision::text,q.previous_plan_revision::text,
 q.occurrence_revision::text AS plan_occurrence_revision,
 q.input_version::text AS validated_input_version,q.progress_version::text AS validated_progress_version,
 o.revision::text AS occurrence_revision,o.publication_revision::text AS publication_revision,
 o.input_version::text,o.progress_version::text,o.status,o.local_date::text AS on_date,
 clock_timestamp()::text AS database_now
 FROM dispatch_assignment_leg a
 JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.occurrence_id=a.occurrence_id AND r.route_id=a.route_id AND r.direction=a.direction
 JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.occurrence_id=r.occurrence_id AND p.plan_id=r.plan_id
 JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
 JOIN occurrence o ON o.tenant_id=a.tenant_id AND o.occurrence_id=a.occurrence_id
 JOIN ride_request req ON req.tenant_id=a.tenant_id AND req.occurrence_id=a.occurrence_id AND req.request_id=a.request_id
 JOIN request_leg l ON l.tenant_id=a.tenant_id AND l.request_id=a.request_id AND l.leg=a.direction
 LEFT JOIN dispatch_assignment_person ap ON ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id
 LEFT JOIN request_rider_leg rr ON rr.tenant_id=ap.tenant_id AND rr.occurrence_id=ap.occurrence_id
 AND rr.request_id=ap.request_id AND rr.person_id=ap.person_id AND rr.leg=ap.direction
 WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.assignment_id=ANY($3::uuid[])
 ORDER BY a.assignment_id,ap.person_id`;

/** Only requested subject profiles, selected recipient and their mutual links.
 * No address, whole household directory or other recipients' phone is loaded.
 * Epochs are actual columns, never defaults when a migration is absent.
 * Contact rank mirrors the canonical selector ONLY to detect ambiguity; the
 * selected number itself comes from the real textPhone entrypoint.
 */
export const CURRENT_PUBLICATION_RECIPIENT_FACTS_SQL = `/* dispatch:current-recipient-facts */
 WITH profiles AS MATERIALIZED (
 SELECT p.person_id::text AS "personId",p.given_name AS "givenName",p.birth_date::text AS "birthDate",
 p.account_state AS "accountState",p.message_language AS "messageLanguage",p.household_notices AS "householdNotices",
 p.revision::text AS revision FROM people_profile p
 WHERE p.tenant_id=$1::uuid AND p.person_id=ANY($2::uuid[]) ORDER BY p.person_id FOR SHARE OF p),
 guardians AS MATERIALIZED (
 SELECT g.minor_id::text AS subject,g.adult_id::text AS adult,g.state,g.notices_on,
 (g.accepted_at IS NOT NULL) AS accepted_once FROM guardian_link g
 WHERE g.tenant_id=$1::uuid AND g.minor_id=ANY($3::uuid[]) AND g.adult_id=$4::uuid
 AND g.state IN('accepted','removed','disputed') ORDER BY g.minor_id,g.link_id FOR SHARE OF g),
 households AS MATERIALIZED (
 SELECT h.person_id::text AS person,h.household_id::text AS household FROM household_member h
 WHERE h.tenant_id=$1::uuid AND h.person_id=ANY($2::uuid[]) AND h.left_on IS NULL
 ORDER BY h.person_id,h.household_id FOR SHARE OF h),
 contacts AS MATERIALIZED (
 SELECT c.contact_id::text AS id,c.value,c.state,c.sign_in,c.created_at::text,
 to_jsonb(c)->>'revision' AS revision FROM contact_point c
 WHERE c.tenant_id=$1::uuid AND c.person_id=$4::uuid AND c.kind='phone'
 AND c.state IN('verified','unverified') ORDER BY c.contact_id FOR SHARE OF c),
 ranked AS (SELECT *,dense_rank() OVER(ORDER BY (state='verified') DESC,sign_in DESC,created_at::timestamptz DESC)::text AS rank FROM contacts),
 consents AS MATERIALIZED (
 SELECT t.state,to_jsonb(t)->>'revision' AS revision FROM text_consent t
 WHERE t.tenant_id=$1::uuid AND t.person_id=$4::uuid AND t.phone=$5 FOR SHARE OF t),
 members AS MATERIALIZED (
 SELECT m.person_id::text AS person,to_jsonb(m)->>'revision' AS revision,m.capabilities
 FROM membership m WHERE m.tenant_id=$1::uuid AND m.person_id=$4::uuid)
 SELECT COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY p."personId") FROM profiles p),'[]'::jsonb) AS profiles,
 COALESCE((SELECT jsonb_agg(to_jsonb(g) ORDER BY g.subject,g.adult,g.state) FROM guardians g),'[]'::jsonb) AS guardians,
 COALESCE((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.person,h.household) FROM households h),'[]'::jsonb) AS households,
 COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM ranked c),'[]'::jsonb) AS contacts,
 COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM consents t),'[]'::jsonb) AS consents,
 COALESCE((SELECT jsonb_agg(to_jsonb(m)) FROM members m),'[]'::jsonb) AS members,
 clock_timestamp()::text AS database_now`;

function factsFromRow(row: Row, subjectIds: string[], recipient: string, on: string,
  phone: {phone: string; verified: boolean}): {facts: NoticePlanningFacts; contact: string; consent: string; membership: string} | null {
  const arrays = [row.profiles,row.guardians,row.households,row.contacts,row.consents,row.members];
  if (arrays.some(a => !Array.isArray(a) || !a.every(object))) return null;
  const profiles = row.profiles as Row[], guardians = row.guardians as Row[], households = row.households as Row[],
    contacts = row.contacts as Row[], consents = row.consents as Row[], members = row.members as Row[];
  const expected = [...new Set([...subjectIds,recipient])];
  if (!sameIds(profiles.map(p => String(p.personId)),expected) || profiles.some(p => !positive(p.revision))
    || members.length!==1 || members[0]!.person!==recipient || !positive(members[0]!.revision)
    || !Array.isArray(members[0]!.capabilities) || !members[0]!.capabilities.includes("member")) return null;
  const top = contacts.filter(c => c.rank === "1");
  if (top.length!==1 || top[0]!.value!==phone.phone || (top[0]!.state==="verified")!==phone.verified
    || !positive(top[0]!.revision) || contacts.some(c => !uuid(c.id) || !positive(c.rank) || !positive(c.revision)
      || !["verified","unverified"].includes(String(c.state)) || typeof c.sign_in!=="boolean" || !instant(c.created_at))
    || new Set(contacts.map(c=>c.id)).size!==contacts.length
    || consents.length!==1 || !positive(consents[0]!.revision) || !["given","stopped","disputed"].includes(String(consents[0]!.state))) return null;
  if (guardians.some(g => !subjectIds.includes(String(g.subject)) || g.adult!==recipient
    || !["accepted","removed","disputed"].includes(String(g.state)) || typeof g.notices_on!=="boolean" || typeof g.accepted_once!=="boolean")
    || households.some(h=>!expected.includes(String(h.person)) || !uuid(h.household))
    || new Set(households.map(h=>h.person)).size!==households.length) return null;
  const selectedHousehold = households.find(h=>h.person===recipient)?.household;
  const subjects: NoticeSubjectFacts[] = subjectIds.map(personId => {
    const links = guardians.filter(g=>g.subject===personId);
    const shared = selectedHousehold!==undefined && households.some(h=>h.person===personId && h.household===selectedHousehold);
    return {personId,guardians:links.filter(g=>g.state==="accepted").map(g=>({adultId:recipient,noticesOn:g.notices_on as boolean})),
      householdMembers:shared?[{personId:recipient,guardianHistory:{accepted:links.some(g=>g.state==="accepted"),
        pastAcceptance:links.some(g=>(g.state==="removed"||g.state==="disputed")&&g.accepted_once===true)}}]:[]};
  });
  // The canonical planner validates profile/date/enumeration facts and alone
  // decides age, own/guardian/household precedence, muted channels and STOP.
  const facts: NoticePlanningFacts = {on:on as IsoDate,riderIds:subjectIds,scope:{kind:"selected-recipient",personId:recipient},
    profiles:profiles as unknown as NoticeProfileFacts[],subjects,
    texts:[{personId:recipient,phone:phone.phone,consent:consents[0]!.state as TextConsentState}]};
  return {facts,contact:top[0]!.revision as string,consent:consents[0]!.revision as string,membership:members[0]!.revision as string};
}

export function createOriginalRequestCurrentPublicationRecipientSource(deps: Pick<RouteDeps,"auth">,
  originalRequest: FastifyRequest, expected: SundayKey): CurrentPublicationRecipientSource {
  const key = Object.freeze({tenantId:expected.tenantId,occurrenceId:expected.occurrenceId});
  const authority = createOriginalRequestProducerAuthority(deps,originalRequest,key);
  let held: PublicationTx | undefined;
  return {async read(tx, submitted) {
    if(!submitted || typeof submitted!=="object")return null;
    const s: PublicationChangeSelection = {tenantId:submitted.tenantId,occurrenceId:submitted.occurrenceId,
      currentPlanId:submitted.currentPlanId,currentPlanRevision:submitted.currentPlanRevision,currentOccurrenceRevision:submitted.currentOccurrenceRevision,
      currentAssignmentIds:Array.isArray(submitted.currentAssignmentIds)?[...submitted.currentAssignmentIds]:[],
      recipientPersonId:submitted.recipientPersonId,recipientAudience:submitted.recipientAudience,direction:submitted.direction,
      aboutPersonIds:Array.isArray(submitted.aboutPersonIds)?[...submitted.aboutPersonIds]:[]};
    if (s.tenantId!==key.tenantId || s.occurrenceId!==key.occurrenceId || (held && held!==tx)
      || ![s.tenantId,s.occurrenceId,s.currentPlanId,s.recipientPersonId].every(uuid)
      || !positive(s.currentPlanRevision) || !positive(s.currentOccurrenceRevision) || !ids(s.currentAssignmentIds) || !ids(s.aboutPersonIds)
      || !["driver","requester"].includes(s.recipientAudience) || !["outbound","return"].includes(s.direction)) return null;
    Object.freeze(s.currentAssignmentIds);Object.freeze(s.aboutPersonIds);Object.freeze(s);
    const initial = await authority(tx,s);if(!initial)return null;
    if (held && held!==tx) throw new PublicationUnavailable();held=tx;
    const requireCurrent = async () => {
      const current=await authority(tx,s);
      if(!current || canonicalDigest(current)!==canonicalDigest(initial))throw new PublicationUnavailable();
      const rows=await tx.query<Row>(PUBLICATION_CHANGE_CONTEXT_SQL),c=rows[0];
      if(rows.length!==1||!c||c.tenant_id!==s.tenantId||c.actor_id!==initial.actorId||c.isolation!=="read committed"
        ||c.actor_role!=="seats_app"||c.login_role!=="seats_app")throw new PublicationUnavailable();
    };
    const observations:string[]=[];
    const query = async (sql:string,args:readonly unknown[]) => {
      await requireCurrent();const rows=structuredClone(await tx.query<Row>(sql,args));await requireCurrent();return rows;
    };
    await requireCurrent();
    const collect = async () => {
      const scope=await query(CURRENT_PUBLICATION_RECIPIENT_SCOPE_SQL,[s.tenantId,s.occurrenceId,s.currentAssignmentIds]);
      const pairs=new Set<string>(),assignments=new Set<string>(),subjects=new Set<string>();let date:string|null=null;
      for(const r of scope){
        if(r.tenant_id!==s.tenantId||r.occurrence_id!==s.occurrenceId||!uuid(r.assignment_id)||!s.currentAssignmentIds.includes(r.assignment_id)
          ||!uuid(r.request_id)||!uuid(r.route_id)||!uuid(r.person_id)||!uuid(r.driver_person_id)||r.direction!==s.direction
          ||r.plan_id!==s.currentPlanId||r.plan_revision!==s.currentPlanRevision||r.publication_revision!==s.currentPlanRevision
          ||!natural(r.previous_plan_revision)||Number(r.previous_plan_revision)+1!==Number(s.currentPlanRevision)
          ||r.plan_occurrence_revision!==s.currentOccurrenceRevision||r.occurrence_revision!==s.currentOccurrenceRevision
          ||r.active!==true||r.person_active!==true||r.rider_active!==true||r.intent!=="required"||r.leg_state!=="assigned"
          ||!positive(r.request_version)||r.current_request_version!==r.request_version||r.status!=="scheduled"
          ||![r.input_version,r.progress_version,r.validated_input_version,r.validated_progress_version].every(natural)
          ||r.input_version!==r.validated_input_version||r.progress_version!==r.validated_progress_version
          ||(s.recipientAudience==="driver"&&r.driver_person_id!==s.recipientPersonId)
          ||typeof r.on_date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(r.on_date)||!instant(r.database_now))return null;
        if(date!==null&&date!==r.on_date)return null;date=r.on_date;
        const pair=r.assignment_id+":"+r.person_id;if(pairs.has(pair)||subjects.has(r.person_id))return null;pairs.add(pair);
        assignments.add(r.assignment_id);subjects.add(r.person_id);observations.push(r.database_now);
      }
      if(!date||!sameIds([...assignments],s.currentAssignmentIds)||!s.aboutPersonIds.every(p=>subjects.has(p)))return null;
      if(s.recipientAudience==="driver"&&!sameIds([...subjects],s.aboutPersonIds))return null;
      await requireCurrent();const phone=await textPhone(tx,s.recipientPersonId);await requireCurrent();if(!phone)return null;
      const riderIds=s.recipientAudience==="driver"?[s.recipientPersonId]:[...subjects].sort();
      const rows=await query(CURRENT_PUBLICATION_RECIPIENT_FACTS_SQL,[s.tenantId,[...new Set([...riderIds,s.recipientPersonId])].sort(),riderIds,s.recipientPersonId,phone.phone]);
      const row=rows[0];if(rows.length!==1||!row||!instant(row.database_now))return null;observations.push(row.database_now);
      const data=factsFromRow(row,riderIds,s.recipientPersonId,date,phone);if(!data)return null;
      const planned=planNoticesFromFacts(data.facts);
      if(!planned||planned.length===0||planned.some(p=>p.personId!==s.recipientPersonId||p.status!=="receiving"||p.phone!==phone.phone||!p.language)
        ||!sameIds(planned.map(p=>p.about),s.recipientAudience==="driver"?[s.recipientPersonId]:s.aboutPersonIds))return null;
      return {contactRevision:data.contact,consentRevision:data.consent,recipientAuthorityRevision:data.membership,
        scopeIdentity:canonicalDigest(withoutClock(scope)),
        fingerprint:canonicalDigest({scope:withoutClock(scope),facts:withoutClock(rows),phone})};
    };
    const first=await collect(),second=first?await collect():null;
    // Close scope again after the awaited recipient reads. The shared authority
    // mutex remains required for every writer; this also detects a stale frame
    // supplied by an integration that changed source while reading facts.
    const finalScope=second?await query(CURRENT_PUBLICATION_RECIPIENT_SCOPE_SQL,[s.tenantId,s.occurrenceId,s.currentAssignmentIds]):null;
    if(finalScope)for(const row of finalScope){if(!instant(row.database_now))return null;observations.push(row.database_now);}
    // Reauthorize after the final actual clock read as well. SQL errors are
    // propagated directly; never issue recovery SQL inside an aborted Tx.
    await requireCurrent();const now=await readCurrentDatabaseClock(tx,observations);await requireCurrent();
    if(!first||!second||!finalScope||first.fingerprint!==second.fingerprint
      ||canonicalDigest(withoutClock(finalScope))!==second.scopeIdentity||!now||!instant(initial.validUntil)
      ||Date.parse(now)>=Date.parse(initial.validUntil))return null;
    return Object.freeze({tenantId:s.tenantId,occurrenceId:s.occurrenceId,recipientPersonId:s.recipientPersonId,
      recipientAudience:s.recipientAudience,direction:s.direction,aboutPersonIds:Object.freeze([...s.aboutPersonIds]),
      contactRevision:first.contactRevision,consentRevision:first.consentRevision,recipientAuthorityRevision:first.recipientAuthorityRevision,
      observedAt:now,validUntil:initial.validUntil});
  }};
}
