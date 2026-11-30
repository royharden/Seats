import { eventAcceptsOffer, readEventOfferWindow } from "./event-offer-window.ts";
import { ensureHousehold } from "../../people/src/household.ts";
import { randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import { canonicalDigest, type AuthorizedContext, type Clock, type CommandEnvelope } from "@seats/shared";
import { z } from "zod";
import { lockOccurrence, localDateKey, occurrenceClocks, clockInstant, type OccurrenceRecord } from "@seats/calendar";
import { localDate, ageOn, assertIsoDate } from "../../people/src/dates.ts";
import { currentEventOfferReceipt } from "./accepted-offer-receipt.ts";
import { appendOutbox, lockCommand, priorReceipt, storeReceipt } from "../../demand/src/receipts.ts";
import { driverEligibility, offerReadiness, readOfferFacts } from "./offer-facts.ts";
import type { Leg } from "./rules.ts";

const uuid = z.string().uuid().transform(s => s.toLowerCase());
const rideAlongDeclaration=z.object({confirmed:z.literal(true),person_ids:z.array(uuid).max(14)
  .refine(ids=>new Set(ids).size===ids.length)}).strict();
export const saveOfferPayload = z.object({ occurrence_id:uuid,vehicle_id:uuid,
  legs:z.array(z.enum(["outbound","return"])).min(1).max(2).refine(a => new Set(a).size===a.length),
  start_point:z.string().trim().min(1).max(500),earliest_leave:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  show_phone_on_day:z.boolean(),ride_alongs:z.object({outbound:rideAlongDeclaration.optional(),return:rideAlongDeclaration.optional()}).strict()
  }).strict().refine(p=>["outbound","return"].every(leg=>p.legs.includes(leg as Leg)===Object.hasOwn(p.ride_alongs,leg)));
export const declareVehiclePayload = z.object({
  occurrence_id: uuid, label: z.string().trim().min(1).max(100),
  seat_count: z.number().int().min(2).max(15), restraint_positions: z.number().int().min(0),
  message_language: z.enum(["en","es","pt-BR"]).optional(),
  create_own_household_if_missing: z.boolean().optional(),
  license_attested: z.literal(true), volunteering: z.literal("driving"),
  tier: z.enum(["every_week","every_week_with_breaks","ask_others_first","emergencies_only"]),
}).strict().refine(p => p.restraint_positions < p.seat_count);

export const withdrawOfferPayload = z.object({ occurrence_id:uuid,offer_id:uuid }).strict();
export type SaveOfferPayload = z.infer<typeof saveOfferPayload>;
export type OfferResult = { family:string; [key:string]:unknown };

export interface TimingScope {
  /** Only set after reading the accepted event revision and audience. */
  eventPreviewDigest?: string;
  tenantId:string; occurrenceId:string; occurrenceRevision:number; inputVersion:number;
  driverId:string; vehicleId:string; legs:readonly Leg[]; startPoint:string; earliestLeave:string;
}
export interface OfferWindow {
  leg:Leg; from:string; to:string;
  /** Exact pre-plan SQL fact, when supplied by the stored synthetic adapter.
   * Legacy/construction windows without this cannot prove a publication ETA. */
  recordedFact?:{factId:string;sourceRevision:number;matrixRevision:string;matrixDigest:string;
    effectiveConfigRevision:string;departureAt:string};
  /** App-owned provenance, never a policy default. Interval covers this leg's
   * actual origin/departure, approach, return/reposition and buffers. */
  provenance:{ kind:"provider_estimate"|"leader_confirmed"|"synthetic_fixture"; reference:string; persistenceAllowed:boolean;
    approachMinutes:number; returnMinutes:number; bufferMinutes:number };
}
export interface SupplyPorts {
  /** Server-only provisional seam, exact SAME Tx/current facts. Missing => hold.
   * Runtime owner must bind actual accepted timing, or explicitly labelled
   * fictional external estimates on the disposable synthetic target only. */
  timing(tx:Tx,scope:Readonly<TimingScope>):Promise<{scope:TimingScope;windows:readonly OfferWindow[]}|null>;
  /** Same-Tx current dispatch custody. No adapter/schema => unavailable, never
   * permission to erase a published promise. D48 owns joined revocation. */
  publicationCustody(tx:Tx,scope:{tenantId:string;occurrenceId:string;offerId:string;
    driverCommitmentId:string;vehicleCommitmentId:string}):Promise<"unpublished"|"published"|"unavailable">;
}

export function validWindows(scope:TimingScope,value:Awaited<ReturnType<SupplyPorts["timing"]>>): value is NonNullable<typeof value> {
  if (!value || canonicalDigest(value.scope)!==canonicalDigest(scope) || !Array.isArray(value.windows)
    || value.windows.length!==scope.legs.length || new Set(value.windows.map(w=>w.leg)).size!==scope.legs.length) return false;
  for (const w of value.windows) {
    const p=w.provenance;
    if (!scope.legs.includes(w.leg) || typeof w.from!=="string" || typeof w.to!=="string"
      || !Number.isFinite(Date.parse(w.from)) || !Number.isFinite(Date.parse(w.to)) || Date.parse(w.from)>=Date.parse(w.to)
      || !p || !["provider_estimate","leader_confirmed","synthetic_fixture"].includes(p.kind)
      || typeof p.reference!=="string" || !p.reference.trim() || p.persistenceAllowed!==true
      || ![p.approachMinutes,p.returnMinutes,p.bufferMinutes].every(n=>typeof n==="number" && Number.isFinite(n) && n>=0)) return false;
    const f=w.recordedFact;
    if(f && (!uuid.safeParse(f.factId).success || !Number.isSafeInteger(f.sourceRevision) || f.sourceRevision<1
      || typeof f.matrixRevision!=="string" || !f.matrixRevision.trim() || !/^[0-9a-f]{64}$/.test(f.matrixDigest)
      || !/^[0-9a-f]{64}$/.test(f.effectiveConfigRevision) || typeof f.departureAt!=="string"
      || !/(Z|[+-]\d{2}:\d{2})$/.test(f.departureAt) || !Number.isFinite(Date.parse(f.departureAt))
      || Date.parse(f.departureAt)<Date.parse(w.from) || Date.parse(f.departureAt)>=Date.parse(w.to)))return false;
  }
  // The same driver/physical vehicle cannot promise overlapping separate legs.
  return !value.windows.some((a,i)=>value.windows.some((b,j)=>i<j && Date.parse(a.from)<Date.parse(b.to) && Date.parse(b.from)<Date.parse(a.to)));
}

async function contextCurrent(tx:Tx,actor:AuthorizedContext):Promise<boolean> {
  if (!actor.capabilities.includes("member")) return false;
  const rows=await tx.query<{tenant_id:string;actor_id:string;member:boolean}>(`/* supply:context */ SELECT
    current_setting('seats.tenant_id',true) AS tenant_id,current_setting('seats.actor_id',true) AS actor_id,
    EXISTS(SELECT 1 FROM membership WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND 'member'=ANY(capabilities)) AS member`,[actor.tenantId,actor.actorId]);
  return rows.length===1 && rows[0]?.tenant_id===actor.tenantId && rows[0]?.actor_id===actor.actorId && rows[0]?.member===true;
}
async function lockInputs(tx:Tx,actor:AuthorizedContext,occurrenceId:string) {
  const occurrence=await lockOccurrence(tx,actor.tenantId,occurrenceId);
  if (occurrence) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:occ-input:' || $1 || ':' || $2,0))",[actor.tenantId,occurrenceId]);
    // The inherited calendar facade predates 0010 and omits kind. Read actual
    // schema data instead of accidentally applying Sunday clocks to one-offs.
    const rows=await tx.query<{kind:string}>("/* supply:kind */ SELECT kind FROM occurrence WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid",[actor.tenantId,occurrenceId]);
    if(rows.length!==1 || !["sunday","one_off"].includes(rows[0]!.kind))throw new Error("Occurrence kind unavailable");
    occurrence.kind=rows[0]!.kind as "sunday"|"one_off";
  }
  return occurrence;
}
async function lockResources(tx:Tx,driverId:string,vehicleId:string) {
  for (const r of [{kind:"driver",id:driverId},{kind:"vehicle",id:vehicleId}].sort((a,b)=>`${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`,"en")))
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:resource:' || $1 || ':' || $2,0))",[r.kind,r.id]);
}
async function begin(tx:Tx,actor:AuthorizedContext,envelope:CommandEnvelope,kind:string,payload:unknown,clock:Clock) {
  // Authorization precedes receipt lookup: stale/foreign callers learn nothing.
  if (envelope.tenant_context.toLowerCase()!==actor.tenantId || !(await contextCurrent(tx,actor))) return {done:{family:"forbidden"} as OfferResult};
  const digest=canonicalDigest({kind,payload});
  await lockCommand(tx,actor,envelope.command_id);
  const prior=await priorReceipt(tx,actor,envelope.command_id,digest,kind);
  if (prior.kind==="conflict") return {done:{family:"idempotency_conflict"} as OfferResult};
  if (prior.kind==="same") {
    const {kind:_kind,...stored}=prior.result;
    return {done:{...stored,...(stored.family==="committed"?{family:"already_applied"}: {})} as OfferResult};
  }
  const receipt=async(result:OfferResult,version=0) => {
    await storeReceipt(tx,actor,envelope.command_id,digest,kind,result,version,clock.now().toISOString());return result;
  };
  return {receipt,done:null};
}
async function advance(tx:Tx,actor:AuthorizedContext,envelope:CommandEnvelope,occurrence:OccurrenceRecord):Promise<number|null> {
  const rows=await tx.query<{version:number}>(`/* supply:advance-stream */ UPDATE tenant_stream SET version=version+1
    WHERE tenant_id=$1::uuid AND version=$2 RETURNING version`,[actor.tenantId,envelope.expected_version]);
  const version=rows[0]?.version;
  if (version===undefined) return null;
  const updated=await tx.query(`/* supply:advance-input */ UPDATE occurrence SET input_version=input_version+1
    WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND input_version=$3 RETURNING input_version`,
    [actor.tenantId,occurrence.occurrenceId,occurrence.inputVersion]);
  if (updated.length!==1) throw new Error("Supply input changed; rollback required");
  return version;
}
async function versionConflict(tx:Tx,actor:AuthorizedContext):Promise<OfferResult> {
  const rows=await tx.query<{version:number}>("/* supply:version */ SELECT version FROM tenant_stream WHERE tenant_id=$1::uuid",[actor.tenantId]);
  return rows.length===1 ? {family:"version_conflict",currentVersion:rows[0]!.version} : {family:"forbidden"};
}
interface OwnOffer extends Record<string,unknown> {
  offer_id:string;vehicle_id:string;status:string;legs:Leg[];
  ride_alongs?:Partial<Record<Leg,{confirmed:boolean;personIds:string[]}>>;
}
const OWN_OFFERS_SQL=`/* supply:own-offers */ SELECT o.offer_id::text,o.vehicle_id::text,o.status,
  ARRAY(SELECT l.leg FROM supply_offer_leg l WHERE l.tenant_id=o.tenant_id AND l.offer_id=o.offer_id ORDER BY l.leg) AS legs,
  COALESCE((SELECT jsonb_object_agg(l.leg,jsonb_build_object('confirmed',
    l.occupancy_declared_at IS NOT NULL AND l.occupancy_declared_by=o.driver_person_id
      AND l.occupancy_declared_count=(SELECT count(*) FROM supply_offer_leg_ride_along r WHERE r.tenant_id=l.tenant_id AND r.offer_id=l.offer_id AND r.leg=l.leg),
    'personIds',COALESCE((SELECT jsonb_agg(r.person_id::text ORDER BY r.position) FROM supply_offer_leg_ride_along r
      WHERE r.tenant_id=l.tenant_id AND r.offer_id=l.offer_id AND r.leg=l.leg),'[]'::jsonb)))
    FROM supply_offer_leg l WHERE l.tenant_id=o.tenant_id AND l.offer_id=o.offer_id),'{}'::jsonb) AS ride_alongs
  FROM supply_offer o WHERE o.tenant_id=$1::uuid AND o.driver_person_id=$2::uuid AND o.occurrence_id=$3::uuid ORDER BY o.answered_at,o.offer_id`;

function canDeclareFirstVehicle(facts: Awaited<ReturnType<typeof readOfferFacts>>, sunday: string, actorId: string): boolean {
  return facts !== null && driverEligibility(facts, sunday, actorId) === "ready"
    && facts.driving_vehicle_id === null && facts.vehicle_id === null;
}

export async function declareFirstVehicle(tx: Tx, actor: AuthorizedContext, envelope: CommandEnvelope, clock: Clock): Promise<OfferResult> {
  const payload = declareVehiclePayload.parse(envelope.payload);
  const frame = await begin(tx, actor, envelope, "supply.declare-first-vehicle", payload, clock);
  if (frame.done) return frame.done;
  const record = frame.receipt!;
  const occurrence = await lockInputs(tx, actor, payload.occurrence_id);
  if (!occurrence || occurrence.status !== "scheduled") return record({ family: "forbidden" });
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:resource:driver:' || $1,0))", [actor.actorId]);
  const now = clock.now(), today = localDate(now, occurrence.timeZone);
  await tx.query("SELECT person_id FROM people_profile WHERE tenant_id=$1::uuid AND person_id=$2::uuid FOR UPDATE", [actor.tenantId,actor.actorId]);
  const households = await tx.query<{household_id:string;joined_on:string}>(`SELECT h.household_id::text, hm.joined_on::text
    FROM household_member hm JOIN household h ON h.tenant_id=hm.tenant_id AND h.household_id=hm.household_id
    JOIN people_profile p ON p.tenant_id=hm.tenant_id AND p.person_id=hm.person_id
    WHERE hm.tenant_id=$1::uuid AND hm.person_id=$2::uuid AND hm.left_on IS NULL
    FOR SHARE OF hm,h,p`, [actor.tenantId,actor.actorId]);
  const facts = await readOfferFacts(tx, actor, today);
  if (households.length > 1 || (households[0] && (households[0].joined_on > today || households[0].household_id !== facts?.household_id)))
    return record({family:"forbidden"});
  if (!households[0] && (payload.create_own_household_if_missing !== true || !facts?.birth_date || ageOn(facts.birth_date, today) < 18))
    return record({family:"missing_fact"});
  if (!canDeclareFirstVehicle(facts, localDateKey(occurrence.localDate), actor.actorId)) return record({ family: "forbidden" });
  if (!facts!.message_language && !payload.message_language) return record({family:"missing_fact"});
  if (payload.message_language && facts!.message_language && facts!.message_language !== payload.message_language)
    return record(await versionConflict(tx,actor));
  const version = await advance(tx, actor, envelope, occurrence);
  if (version === null) return record(await versionConflict(tx, actor));
  if (payload.message_language && facts!.message_language === null) {
    const updated = await tx.query(`UPDATE people_profile SET message_language=$3,revision=revision+1
      WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND message_language IS NULL RETURNING revision`,
      [actor.tenantId,actor.actorId,payload.message_language]);
    if (updated.length !== 1) throw new Error("Driver's message language changed");
  }
  const householdId = households[0]?.household_id ?? await ensureHousehold(tx, actor, clock, today);
  const links = await tx.query(`SELECT household_id FROM household_member WHERE tenant_id=$1::uuid AND person_id=$2::uuid
    AND household_id=$3::uuid AND joined_on<=$4::date AND left_on IS NULL FOR SHARE`, [actor.tenantId,actor.actorId,householdId,today]);
  if (links.length !== 1) throw new Error("Current household changed during vehicle declaration");
  const at = now.toISOString();
  const vehicles = await tx.query<{vehicle_id: string}>(`INSERT INTO supply_physical_vehicle
    (owner_person_id,seat_count,restraint_positions,created_at,updated_at)
    VALUES ($1::uuid,$2,$3,$4::timestamptz,$4::timestamptz) RETURNING vehicle_id::text`,
    [actor.actorId, payload.seat_count, payload.restraint_positions, at]);
  const vehicleId = vehicles[0]!.vehicle_id;
  await tx.query(`INSERT INTO supply_vehicle (tenant_id,vehicle_id,household_id,declared_by,label,created_at,updated_at)
    VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6::timestamptz,$6::timestamptz)`,
    [actor.tenantId, vehicleId, householdId, actor.actorId, payload.label, at]);
  const setup = await tx.query(`INSERT INTO supply_driver_setup
    (tenant_id,person_id,volunteering,license_attested_at,tier,driving_vehicle_id,updated_at)
    VALUES ($1::uuid,$2::uuid,'driving',$3::timestamptz,$4,$5::uuid,$3::timestamptz)
    ON CONFLICT (tenant_id,person_id) DO UPDATE SET volunteering=EXCLUDED.volunteering,
    license_attested_at=EXCLUDED.license_attested_at,tier=EXCLUDED.tier,driving_vehicle_id=EXCLUDED.driving_vehicle_id,
    updated_at=EXCLUDED.updated_at WHERE supply_driver_setup.driving_vehicle_id IS NULL RETURNING person_id`,
    [actor.tenantId, actor.actorId, at, payload.tier, vehicleId]);
  if (setup.length !== 1) throw new Error("Driver setup changed during first vehicle declaration");
  return record({family:"committed", vehicleId, committedVersion:version}, version);
}

/** Requires canonical session/current-purpose before entry; never opens/retries Tx. */
export async function saveDriverOffer(tx:Tx,actor:AuthorizedContext,envelope:CommandEnvelope,clock:Clock,ports:SupplyPorts):Promise<OfferResult> {
  const p=saveOfferPayload.parse(envelope.payload);
  const frame=await begin(tx,actor,envelope,"supply.save",p,clock);if(frame.done){
    if(frame.done.family==="already_applied" && frame.done.eventPreviewDigest){
      const replayOccurrence=await lockInputs(tx,actor,p.occurrence_id);
      if(replayOccurrence?.kind!=="one_off")return {family:"forbidden"};
      const access=await readEventOfferWindow(tx,actor,p.occurrence_id,replayOccurrence.revision);
      if(access.family!=="ready")return {family:access.family};
      if(access.window.digest!==frame.done.eventPreviewDigest ||
        (frame.done.eventRevision!==undefined && replayOccurrence.revision!==frame.done.eventRevision))
        return {family:"event_revised",commandId:envelope.command_id};
    }
    return frame.done;
  }
  const record=frame.receipt!;
  const occurrence=await lockInputs(tx,actor,p.occurrence_id);
  if (!occurrence) return record({family:"forbidden"});
  if (occurrence.status!=="scheduled") return record({family:"cutoff_closed"});
  const eventAccess=occurrence.kind==="one_off" ? await readEventOfferWindow(tx,actor,p.occurrence_id,occurrence.revision) : null;
  if(eventAccess && eventAccess.family!=="ready")return record({family:eventAccess.family});
  const window=eventAccess?.window;
  if(window && !eventAcceptsOffer(window,clock.now()))return record({family:"cutoff_closed"});
  await lockResources(tx,actor.actorId,p.vehicle_id);
  const sunday=localDateKey(occurrence.localDate), today=localDate(clock.now(),window?.timezone ?? occurrence.timeZone);
  const facts=await readOfferFacts(tx,actor,today),ready=offerReadiness(facts,sunday,actor.actorId,p.vehicle_id);
  if(ready!=="ready")return record({family:ready});
  const current=await tx.query<OwnOffer>(OWN_OFFERS_SQL,[actor.tenantId,actor.actorId,p.occurrence_id]);
  if(current.some(o=>o.status==="confirmed"))return record(await versionConflict(tx,actor));
  const rideAlongIds=[...new Set(p.legs.flatMap(leg=>p.ride_alongs[leg]!.person_ids))];
  if(rideAlongIds.includes(actor.actorId))return record({family:"missing_fact"});
  const rideAlongs=rideAlongIds.length ? await tx.query<{person_id:string;car_seat_need:string;birth_date:string|null;sex:string;guardian:boolean}>(`/* supply:ride-along-facts */ SELECT q.person_id::text,p.car_seat_need,p.birth_date::text,p.sex,
    EXISTS(SELECT 1 FROM guardian_link g WHERE g.tenant_id=$1::uuid AND g.adult_id=$5::uuid AND g.minor_id=q.person_id AND g.state='accepted') AS guardian
    FROM unnest($3::uuid[]) WITH ORDINALITY q(person_id,position)
    JOIN membership m ON m.tenant_id=$1::uuid AND m.person_id=q.person_id
    JOIN people_profile p ON p.tenant_id=m.tenant_id AND p.person_id=m.person_id AND p.account_state<>'merged'
    JOIN household_member hm ON hm.tenant_id=m.tenant_id AND hm.person_id=m.person_id
      AND hm.household_id=$2::uuid AND hm.left_on IS NULL AND hm.joined_on<=$4::date ORDER BY q.position`,
    [actor.tenantId,facts!.household_id,rideAlongIds,today,actor.actorId]) : [];
  if(rideAlongs.length!==rideAlongIds.length || rideAlongs.some((r,i)=>{
    if(r.person_id!==rideAlongIds[i] || !["none","needed"].includes(r.car_seat_need) || !["male","female"].includes(r.sex) || !r.birth_date)return true;
    try{assertIsoDate(r.birth_date);return ageOn(r.birth_date,sunday)<0 || (ageOn(r.birth_date,sunday)<18 && r.guardian!==true);}catch{return true;}
  }))return record({family:"missing_fact"});
  for(const leg of p.legs){const ids=p.ride_alongs[leg]!.person_ids;
    if(1+ids.length>facts!.seat_count! || rideAlongs.filter(r=>ids.includes(r.person_id) && r.car_seat_need==="needed").length>facts!.restraint_positions!)return record({family:"capacity_unavailable"});}
  const scope:TimingScope={...(window ? {eventPreviewDigest:window.digest} : {}),tenantId:actor.tenantId,occurrenceId:p.occurrence_id,occurrenceRevision:occurrence.revision,
    inputVersion:occurrence.inputVersion,driverId:actor.actorId,vehicleId:p.vehicle_id,legs:[...p.legs].sort(),
    startPoint:p.start_point,earliestLeave:p.earliest_leave};
  // Capture the adapter's entire result synchronously at the handoff. Readonly
  // types do not own runtime objects: a shared adapter alias may change during
  // later SQL waits. Validate and persist only this private deep snapshot.
  const timing=structuredClone(await ports.timing(tx,Object.freeze({...scope,legs:Object.freeze([...scope.legs])})));
  if(!validWindows(scope,timing))return record({family:"missing_fact"});
  // Same-tenant hold only. A row for another ward is not this driver's conflict
  // and its identity is not copied into the refusal.
  for (const w of timing.windows) {
    for (const [kind, id] of [["driver", actor.actorId], ["vehicle", p.vehicle_id]] as const) {
      const held = await tx.query<{tenant_id:string}>(`/* supply:overlap-hold */ SELECT tenant_id::text
        FROM resource_commitment
        WHERE tenant_id=$1::uuid AND resource_kind=$2 AND resource_id=$3::uuid
          AND during && tstzrange($4::timestamptz,$5::timestamptz,'[)')`,
        [actor.tenantId, kind, id, w.from, w.to]);
      if (held.some(row => row.tenant_id === actor.tenantId)) return record({family:"capacity_unavailable"});
    }
  }
  const offerId=randomUUID(),outboxId=randomUUID(),now=clock.now().toISOString();
  if(window && !eventAcceptsOffer(window,new Date(now)))return record({family:"cutoff_closed"});
  const marks=window ? null : occurrenceClocks(occurrence,new Date(now));
  const phase=!marks?"before_cutoff":Date.parse(now)<clockInstant(marks,"resolve_cutoff").getTime()?"before_cutoff"
    :Date.parse(now)<clockInstant(marks,"late_close").getTime()?"after_cutoff":"after_late_close";
  // A known exclusion conflict is a neutral durable refusal, never a replay of
  // an uncertain transaction. Savepoint rolls back *all* attempted local effects.
  await tx.query("SAVEPOINT supply_effect");
  try {
    const version=await advance(tx,actor,envelope,occurrence);
    if(version===null){await tx.query("ROLLBACK TO SAVEPOINT supply_effect");await tx.query("RELEASE SAVEPOINT supply_effect");return record(await versionConflict(tx,actor));}
    await tx.query(`/* supply:insert-offer */ INSERT INTO supply_offer
      (tenant_id,offer_id,occurrence_id,sunday,driver_person_id,vehicle_id,show_phone_on_day,status,source,
       household_revision,vehicle_revision,start_point,earliest_leave,phase,channel,answered_at)
      VALUES ($1::uuid,$2::uuid,$3::uuid,$4::date,$5::uuid,$6::uuid,$7,'confirmed','later_yes',$8,$9,$10,$11::time,$13,'app',$12::timestamptz)`,
      [actor.tenantId,offerId,p.occurrence_id,sunday,actor.actorId,p.vehicle_id,p.show_phone_on_day,
        facts!.household_revision,facts!.vehicle_revision,p.start_point,p.earliest_leave,now,phase]);
    for(const w of timing.windows){
      const driver=randomUUID(),vehicle=randomUUID();
      for(const [kind,id,commitment] of [["driver",actor.actorId,driver],["vehicle",p.vehicle_id,vehicle]])
        await tx.query(`/* supply:insert-reservation */ INSERT INTO resource_commitment
          (tenant_id,commitment_id,resource_kind,resource_id,during) VALUES($1::uuid,$2::uuid,$3,$4::uuid,tstzrange($5::timestamptz,$6::timestamptz,'[)'))`,
          [actor.tenantId,commitment,kind,id,w.from,w.to]);
      await tx.query(`/* supply:insert-leg */ INSERT INTO supply_offer_leg
        (tenant_id,offer_id,leg,driver_commitment_id,vehicle_commitment_id,occupancy_declared_at,occupancy_declared_by,occupancy_declared_count,timing_fact_id)
        VALUES($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,$6::timestamptz,$7::uuid,$8,$9::uuid)`,[actor.tenantId,offerId,w.leg,driver,vehicle,now,actor.actorId,p.ride_alongs[w.leg]!.person_ids.length,w.recordedFact?.factId??null]);
      for(const [index,personId] of p.ride_alongs[w.leg]!.person_ids.entries())await tx.query(`/* supply:insert-ride-along */ INSERT INTO supply_offer_leg_ride_along
        (tenant_id,offer_id,leg,position,person_id) VALUES($1::uuid,$2::uuid,$3,$4,$5::uuid)`,[actor.tenantId,offerId,w.leg,index+1,personId]);
    }
    await appendOutbox(tx,actor.tenantId,outboxId,envelope.command_id,"supply.offer_confirmed",
      {offer_id:offerId,occurrence_id:p.occurrence_id,legs:[...p.legs].sort(),
        timingReferences:timing.windows.map(w=>({leg:w.leg,kind:w.provenance.kind,reference:w.provenance.reference,recordedFact:w.recordedFact??null})),
        deliveryConsent:facts!.consent_state==="given"?"current_given":"not_authorized"},now);
    const result={family:"committed",...(window ? {eventPreviewDigest:window.digest,eventRevision:occurrence.revision} : {}),commandId:envelope.command_id,offerId,committedVersion:version,outboxId,
      value:{offerId,vehicleId:p.vehicle_id,legs:[...p.legs].sort()}};
    await record(result,version);
    if(window){
      const final=await readEventOfferWindow(tx,actor,p.occurrence_id,occurrence.revision);
      const refusal=final.family!=="ready" ? final.family : final.window.digest!==window.digest ? "version_conflict"
        : !eventAcceptsOffer(final.window,clock.now()) ? "cutoff_closed" : null;
      if(refusal){
        await tx.query("ROLLBACK TO SAVEPOINT supply_effect");
        await tx.query("RELEASE SAVEPOINT supply_effect");
        return record({family:refusal});
      }
    }
    await tx.query("RELEASE SAVEPOINT supply_effect");return result;
  }catch(error){
    await tx.query("ROLLBACK TO SAVEPOINT supply_effect");await tx.query("RELEASE SAVEPOINT supply_effect");
    if((error as {code?:string})?.code==="23P01")return record({family:"capacity_unavailable"});
    throw error;
  }
}

export async function withdrawDriverOffer(tx:Tx,actor:AuthorizedContext,envelope:CommandEnvelope,clock:Clock,ports:SupplyPorts):Promise<OfferResult>{
  const p=withdrawOfferPayload.parse(envelope.payload),frame=await begin(tx,actor,envelope,"supply.withdraw",p,clock);
  if(frame.done)return frame.done;const record=frame.receipt!;
  const occurrence=await lockInputs(tx,actor,p.occurrence_id);if(!occurrence)return record({family:"forbidden"});
  const rows=await tx.query<OwnOffer>(OWN_OFFERS_SQL,[actor.tenantId,actor.actorId,p.occurrence_id]);
  const own=rows.find(o=>o.offer_id===p.offer_id);if(!own)return record({family:"forbidden"});
  if(own.status!=="confirmed")return record({family:"offer_no_longer_available"});
  await lockResources(tx,actor.actorId,own.vehicle_id);
  const legs=await tx.query<{leg:Leg;driver_commitment_id:string;vehicle_commitment_id:string}>(`/* supply:own-leg-custody */ SELECT l.leg,l.driver_commitment_id::text,l.vehicle_commitment_id::text
    FROM supply_offer_leg l JOIN resource_commitment d ON d.tenant_id=l.tenant_id AND d.commitment_id=l.driver_commitment_id
      AND d.resource_kind='driver' AND d.resource_id=$3::uuid AND NOT isempty(d.during)
    JOIN resource_commitment v ON v.tenant_id=l.tenant_id AND v.commitment_id=l.vehicle_commitment_id
      AND v.resource_kind='vehicle' AND v.resource_id=$4::uuid AND NOT isempty(v.during)
    WHERE l.tenant_id=$1::uuid AND l.offer_id=$2::uuid ORDER BY l.leg FOR UPDATE OF d,v`,[actor.tenantId,p.offer_id,actor.actorId,own.vehicle_id]);
  if(legs.length===0 || legs.length!==own.legs.length)return record({family:"missing_fact"});
  for(const l of legs)if(await ports.publicationCustody(tx,{tenantId:actor.tenantId,occurrenceId:p.occurrence_id,offerId:p.offer_id,
    driverCommitmentId:l.driver_commitment_id,vehicleCommitmentId:l.vehicle_commitment_id})!=="unpublished")return record({family:"missing_fact"});
  const version=await advance(tx,actor,envelope,occurrence);if(version===null)return record(await versionConflict(tx,actor));
  await tx.query(`/* supply:withdraw */ UPDATE supply_offer SET status='withdrawn',withdrawn_at=$3::timestamptz
    WHERE tenant_id=$1::uuid AND offer_id=$2::uuid AND driver_person_id=$4::uuid AND status='confirmed'`,[actor.tenantId,p.offer_id,clock.now().toISOString(),actor.actorId]);
  for(const l of legs)await tx.query(`/* supply:release-unpublished */ UPDATE resource_commitment SET during='empty'::tstzrange
    WHERE tenant_id=$1::uuid AND ((commitment_id=$2::uuid AND resource_kind='driver' AND resource_id=$4::uuid)
      OR (commitment_id=$3::uuid AND resource_kind='vehicle' AND resource_id=$5::uuid))`,[actor.tenantId,l.driver_commitment_id,l.vehicle_commitment_id,actor.actorId,own.vehicle_id]);
  const outboxId=randomUUID();await appendOutbox(tx,actor.tenantId,outboxId,envelope.command_id,"supply.offer_withdrawn",{offer_id:p.offer_id,occurrence_id:p.occurrence_id,legs:own.legs},clock.now().toISOString());
  return record({family:"committed",commandId:envelope.command_id,offerId:p.offer_id,committedVersion:version,outboxId},version);
}

export async function readOwnSupply(tx:Tx,actor:AuthorizedContext,occurrenceId:string,clock:Clock){
  if(!(await contextCurrent(tx,actor)))return null;
  const rows=await tx.query<{sunday:string;timezone:string;input_version:number;kind:string;revision:number}>(`/* supply:read-occurrence */ SELECT o.local_date::text AS sunday,t.timezone,o.input_version,o.kind,o.revision
    FROM occurrence o JOIN tenant t ON t.tenant_id=o.tenant_id WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid`,[actor.tenantId,occurrenceId]);
  const o=rows[0];if(!o)return null;
  const f=await readOfferFacts(tx,actor,localDate(clock.now(),o.timezone));
  const version=await tx.query<{version:number}>("/* supply:version */ SELECT version FROM tenant_stream WHERE tenant_id=$1::uuid",[actor.tenantId]);
  if(!version[0] || !Number.isSafeInteger(version[0].version) || version[0].version<0 || !Number.isSafeInteger(o.input_version) || o.input_version<0)return null;
  const offers=await tx.query<OwnOffer>(OWN_OFFERS_SQL,[actor.tenantId,actor.actorId,occurrenceId]);
  const readiness=offerReadiness(f,o.sunday,actor.actorId);
  const people=readiness==="ready" ? await tx.query<{person_id:string;given_name:string;birth_date:string|null;sex:string;car_seat_need:string;guardian:boolean}>(`/* supply:own-picker */ SELECT p.person_id::text,p.given_name,p.birth_date::text,p.sex,p.car_seat_need,
    EXISTS(SELECT 1 FROM guardian_link g WHERE g.tenant_id=p.tenant_id AND g.adult_id=$2::uuid AND g.minor_id=p.person_id AND g.state='accepted') AS guardian
    FROM household_member hm JOIN people_profile p ON p.tenant_id=hm.tenant_id AND p.person_id=hm.person_id
    JOIN membership m ON m.tenant_id=p.tenant_id AND m.person_id=p.person_id
    WHERE hm.tenant_id=$1::uuid AND hm.household_id=$3::uuid AND hm.left_on IS NULL AND hm.joined_on<=$4::date
      AND p.person_id<>$2::uuid AND p.account_state<>'merged' ORDER BY p.given_name,p.person_id`,
    [actor.tenantId,actor.actorId,f!.household_id,localDate(clock.now(),o.timezone)]) : null;
  const rideAlongPeople=people?.map(person=>{
    const missingFacts:string[]=[];let age:number|null=null;
    try{if(person.birth_date){assertIsoDate(person.birth_date);age=ageOn(person.birth_date,o.sunday);}}catch{/* unresolved */}
    if(age===null || age<0)missingFacts.push("birth_date");
    if(!["male","female"].includes(person.sex))missingFacts.push("sex");
    if(!["none","needed"].includes(person.car_seat_need))missingFacts.push("restraint_need");
    if(age!==null && age<18 && !person.guardian)missingFacts.push("guardian_link");
    return {personId:person.person_id,displayName:person.given_name,missingFacts};
  })??null;
  const missingDeclaration = f?.account_state === "claimed" && (typeof f.full_time_missionary !== "boolean"
    || f.missionary_recorded_by !== actor.actorId || !f.missionary_recorded_at || !Number.isFinite(Date.parse(f.missionary_recorded_at)));
  const driverFactRevision = missingDeclaration && Number.isSafeInteger(f?.profile_revision) ? f!.profile_revision : undefined;
  if (o.kind === "one_off") {
    const access = await readEventOfferWindow(tx,actor,occurrenceId,o.revision);
    if (access.family !== "ready") return null;
    for (const offer of offers) {
      if (offer.status === "confirmed" && !await currentEventOfferReceipt(tx,actor.tenantId,occurrenceId,
        actor.actorId,offer,o.revision,access.window.digest)) return null;
    }
    const final = await readEventOfferWindow(tx,actor,occurrenceId,o.revision);
    if (final.family !== "ready" || final.window.digest !== access.window.digest) return null;
  }
  return {driverFactRevision, firstVehicleNeedsLanguage: f?.message_language === null, firstVehicleNeedsHousehold: !f?.household_id,occurrenceId,inputVersion:String(o.input_version),tenantVersion:version[0].version,readiness,canDeclareFirstVehicle:canDeclareFirstVehicle(f,o.sunday,actor.actorId),rideAlongPeople,
    vehicle:f?.vehicle_id && f.vehicle_household_id===f.household_id ? {vehicleId:f.vehicle_id,label:f.vehicle_label,seatCount:f.seat_count,restraintPositions:f.restraint_positions,revision:f.vehicle_revision,retired:f.vehicle_retired} : null,
    offers:offers.map(v=>({offerId:v.offer_id,vehicleId:v.vehicle_id,status:v.status,legs:v.legs,rideAlongs:v.ride_alongs??null}))};
}
