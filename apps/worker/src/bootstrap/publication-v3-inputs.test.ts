import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {registerHooks} from "node:module";
import test from "node:test";
import type {Tx} from "@seats/db";
import {canonicalDigest} from "../../../../packages/shared/src/digest.ts";
import {createPublicationWorkerRpc} from "./publication-worker-rpc.ts";
import {PUBLICATION_V3_ALGORITHM, PUBLICATION_V3_DECISION, publicationAuthenticatedCurrentDecisionFrame} from "./publication-current-decision-v3.ts";
import type {QualifiedPublicationV3Authority} from "./publication-v3-inputs.ts";

// Resolve workspace packages to the same checked-out sources in this offline candidate.
const aliases:Record<string,string> = {"@seats/people":"domain/people/src/index.ts", "@seats/i18n":"i18n/src/index.ts",
  "@seats/shared":"shared/src/digest.ts"};
const hook = registerHooks({resolve(name,context,next) {
  return Object.hasOwn(aliases,name)
    ? {url:new URL("../../../../packages/"+aliases[name],import.meta.url).href,shortCircuit:true}
    : next(name,context);
}});
const {createPublicationV3InputReader} = await import("./publication-v3-inputs.ts").finally(()=>hook.deregister());
const id = (n:number) => "10000000-0000-4000-8000-"+String(n).padStart(12,"0");
const now = "2026-10-18T12:00:00.000000Z", until = "2026-10-18T12:02:00.000000Z";
const micros = String(Date.parse(now)*1000), expiry = String(Date.parse(now)*1000+30000000);
const tenant=id(1), source=id(2), occurrence=id(3), person=id(7), rider=id(15), route=id(12), attempt=id(20);

async function exercise(scenario:string) {
  const notice = {tenantId:tenant,sourceOutboxId:source,occurrenceId:occurrence,occurrenceRevision:"4",planId:id(5),planRevision:"6",
    recipientPersonId:person,recipientAudience:"requester",contactRevision:"8",consentRevision:"9",recipientAuthorityRevision:"10",
    template:"rider-assignment.v1",templateVersion:"1",locale:"en",purpose:"assignment",
    params:{driverFirstName:"Alex",vehicle:"Blue van",readyWindow:"09:00–09:10",leg:"outbound"},logicalKey:"fixture",expiresAt:null,changeClass:null};
  const ids=[id(11)], about=[rider];
  const frame={notice,outboxNotice:structuredClone(notice),eventType:"dispatch.publication_notice",messagingPurpose:"messaging.dispatch",
    permittedPersonIds:[person],recipientKind:"member",currentOccurrenceRevision:scenario==="stale-origin"?"5":"4",currentPlanRevision:"6",
    previousPlanRevision:"5",occurrenceStatus:"scheduled",assignments:[{assignmentId:ids[0],routeId:route,requestId:id(13),direction:"outbound",
      linkedPlanId:id(5),linkedPlanRevision:"6",driverId:id(14),active:true,people:[{personId:rider,active:true}]}],
    aboutPersonIds:about,displayedSubjectIds:about,outboxAssignmentIds:ids,outboxAboutPersonIds:about,outboxDisplayedSubjectIds:about,
    profiles:[{personId:id(14),givenName:"Alex"},{personId:rider,givenName:"Sam"}],validUntil:until,databaseNow:now};
  const facts={on:"2026-10-18",riderIds:about,scope:{kind:"selected-recipient",personId:person},
    profiles:[{personId:person,givenName:"Adult",birthDate:"1980-01-01",accountState:"claimed",messageLanguage:"en",householdNotices:true},
      {personId:rider,givenName:"Sam",birthDate:"2016-01-01",accountState:"record",messageLanguage:null,householdNotices:false}],
    subjects:[{personId:rider,guardians:[{adultId:person,noticesOn:true}],householdMembers:[]}],
    texts:[{personId:person,phone:"+12025550169",consent:scenario==="stopped"?"stopped":"given"}]};
  let leaseRow:Record<string,unknown>={}, binding="", inspected=false;
  const tx={async query(sql:string,p:unknown[]) {
    if(sql.includes("seats_claim_")) {
      leaseRow={tenant_id:tenant,job_id:source,lease_id:p[3],occurrence_id:occurrence,purpose:"messaging.dispatch",holder_id:p[2],
        revision:"3",permitted_person_ids:[person],recipient_person_id:person,recipient_audience:"requester",about_person_ids:about,
        valid_until:until,database_now:now,change_class:null};
      return [leaseRow];
    }
    if(sql.includes("seats_require_")) return [{...leaseRow,database_now:inspected && scenario==="expired"?"2026-10-18T12:00:30.000000Z":now}];
    if(sql.includes("seats_resolve_current_")) return [{tenant_id:tenant,source_outbox_id:source,occurrence_id:scenario==="foreign"?id(99):occurrence,database_now:now}];
    if(sql.includes("seats_read_publication_origin")) return [{origin:frame}];
    if(sql.includes("seats_read_publication_recipient_facts")) return [{tenant_id:tenant,job_id:source,occurrence_id:occurrence,
      recipient_person_id:person,recipient_audience:"requester",about_person_ids:about,revision:"3",valid_until:until,database_now:now,
      contact_revision:"8",consent_revision:"9",recipient_authority_revision:"10",local_today:facts.on,timezone:"America/New_York",facts}];
    if(sql.includes("relationship_facts")) return [{graph:{databaseNow:now,selectedRoute:scenario==="wrong-route"?id(98):route}}];
    if(sql.includes("current_safety")) return scenario==="missing-safety"?[]:[{safety:{databaseNow:now,current:scenario!=="unsafe"}}];
    assert.match(sql,/seats_publication_decision_context/);
    if(scenario==="missing-context") return [];
    assert.equal(p[6],attempt);
    binding=createHash("sha256").update(String(p[3])).digest("hex");
    return [{target_id:id(21),key_id:id(22),key_version:"v1",database_oid:"1",server_started_micros:"2",backend_pid:"3",transaction_id:"4",
      lease_token_binding:binding,algorithm_version:PUBLICATION_V3_ALGORITHM,decision:PUBLICATION_V3_DECISION,expires_micros:expiry,database_now_micros:micros}];
  }} as Tx;
  const rpc=createPublicationWorkerRpc(tx), lease=await rpc.claim({tenantId:tenant,sourceOutboxId:source,holderId:"fixture"});
  assert.ok(lease);
  const authority:QualifiedPublicationV3Authority = {
    rpc:scenario==="other-tx"?createPublicationWorkerRpc({...tx}):rpc,targetId:id(21),keyId:scenario==="wrong-key"?id(99):id(22),
    async inspect(evidence) {
      inspected=true;
      assert.deepEqual(evidence.origin.selectedRouteIds,[route]);
      assert.equal(evidence.recipient.personId,person);
      const graph=evidence.relationships as {selectedRoute:string};
      if(graph.selectedRoute!==route || !(evidence.safety as {current:boolean}).current || scenario==="no-journal") return null;
      return {evidenceDigest:scenario==="other-batch"?"0".repeat(64):canonicalDigest(evidence),originFingerprint:"a".repeat(64),
        recipientFingerprint:"b".repeat(64),currentSafetyFingerprint:"c".repeat(64),validUntilMicros:scenario==="short-authority"?micros:expiry};
    }
  };
  const result=await createPublicationV3InputReader(rpc,scenario==="no-authority"?null:authority)(lease,attempt);
  if(scenario==="current") {
    assert.deepEqual(result,publicationAuthenticatedCurrentDecisionFrame(["v1",id(22),id(21),"1","2","3","4",tenant,source,
      lease.leaseId,"3",attempt,"a".repeat(64),"b".repeat(64),PUBLICATION_V3_ALGORITHM,PUBLICATION_V3_DECISION,expiry,binding,
      "assignment","c".repeat(64),micros]));
  } else assert.equal(result,null);
}
for (const scenario of ["current","no-authority","other-tx","no-journal","foreign","wrong-route","wrong-key","stopped",
  "missing-safety","unsafe","missing-context","other-batch","short-authority","expired"]) {
  test("unsigned v3 input collection: "+scenario,()=>exercise(scenario));
}
test("stale canonical occurrence fails its origin read",()=>assert.rejects(exercise("stale-origin"),/origin DATA unavailable/));
