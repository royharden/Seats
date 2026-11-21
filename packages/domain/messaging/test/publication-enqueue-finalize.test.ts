import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { registerHooks } from "node:module";
import type { Pool } from "pg";
import { publicationAuthenticatedCurrentDecisionFrame } from "../../../../apps/worker/src/bootstrap/publication-current-decision-v3.ts";

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");
const draft = read("../../../db/migrations/0061_publication_enqueue_finalize.sql");
const grants = read("../../../db/migrations/0062_local_notice_dispatch.sql").replace(/--[^\n]*/g, "");
const rpc = read("../../../../apps/worker/src/bootstrap/publication-worker-rpc.ts");
const sql = draft.replace(/--[^\n]*/g, "");
const signature = "uuid,uuid,uuid,text,text,bigint,uuid,text,text,text,text,text,text,text";
const args = ["tenant","source","lease","token","holder","revision","attempt","origin","recipient","proof",
  "purpose","safety","expires","prior"];

test("SQL argument order and result match the current worker RPC only", () => {
  const formal = /CREATE FUNCTION public\.seats_finalize_publication_enqueue\(([^)]+)\)/.exec(sql)![1]!;
  const pairs = formal.trim().split(/\s*,\s*/).map(s => s.split(/\s+/));
  assert.deepEqual(pairs.map(p => p[0]), args.map(a => "p_"+a));
  assert.equal(pairs.map(p => p[1]).join(","), signature);
  const casts = signature.split(",").map((type,i) => "$"+(i+1)+"::"+type);
  assert.ok(rpc.includes("public.seats_finalize_publication_enqueue("+casts.join(",")+")"));
  assert.match(sql,/RETURNS TABLE\(intent_id uuid,created boolean,intent_state text,outcome text\)/);
});

test("finalizer stops before intent or receipt writes unless the database is admitted for local mock delivery", () => {
  const hold = sql.indexOf("RAISE EXCEPTION 'Current v3 publication decision verifier unavailable' USING ERRCODE='55000'");
  assert.ok(hold > sql.indexOf("INTO STRICT frame") && hold < sql.indexOf("INSERT INTO public.message_intent AS i"));
  // RD-4: the stop is no longer unconditional, but its only way past is the admission marker,
  // which no login can create and which the migration runner creates for local/test only.
  const finalizer = sql.slice(sql.indexOf("CREATE FUNCTION public.seats_finalize_publication_enqueue"));
  assert.match(finalizer, /IF NOT public\.seats_local_mock_delivery_admitted\(\) THEN\s+RAISE EXCEPTION 'Current v3 publication decision verifier unavailable' USING ERRCODE='55000';\s+END IF;/);
  assert.equal(finalizer.split("seats_local_mock_delivery_admitted").length, 2);
  assert.equal(finalizer.split("RAISE EXCEPTION 'Current v3").length, 2);
  const admitted = sql.split("AS $admit$")[1]!.split("$admit$")[0]!;
  assert.match(admitted, /FROM pg_catalog\.pg_roles r WHERE r\.rolname='seats_local_mock_delivery'/);
  assert.doesNotMatch(admitted, /current_setting|seats\.env/); // never a session-settable switch
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.seats_local_mock_delivery_admitted\(\) FROM PUBLIC,seats_app,seats_worker/);
  // The login's EXECUTE lives in 0062, and every 0062 entry point carries the same refusal.
  assert.match(grants, /GRANT EXECUTE ON FUNCTION public\.seats_finalize_publication_enqueue\(uuid,uuid,uuid,text,text,bigint,uuid,text,text,text,text,text,text,text\)\s+TO seats_worker/);
  for (const name of ["seats_claim_local_notice_dispatch", "seats_witness_local_notice_dispatch", "seats_record_local_notice_outcome"]) {
    const body = grants.split("CREATE FUNCTION public." + name)[1]!.split("ALTER FUNCTION")[0]!;
    assert.match(body, /BEGIN\s+IF NOT public\.seats_local_mock_delivery_admitted\(\) THEN\s+RAISE EXCEPTION '[^']+' USING ERRCODE='55000';\s+END IF;/, name);
    assert.match(body, /public\.seats_publication_worker_source\(NULL,p_source\)/, name);
  }
  // The login gains EXECUTE only, never a table privilege on the messaging storage.
  assert.doesNotMatch(grants, /GRANT[^;]*ON (?:TABLE )?public\.(?:message_intent|delivery_attempt)[^;]*TO[^;]*\bseats_(?:worker|app)\b/);
  assert.match(grants, /CREATE UNIQUE INDEX delivery_attempt_one_per_intent ON public\.delivery_attempt\(tenant_id,intent_id\)/);
  assert.doesNotMatch(sql,/GRANT EXECUTE|INSERT INTO public.delivery_attempt|UPDATE public.delivery_attempt/i);
  const fields = Array.from({length:21}, (_,i) => String(i+1));
  const actual = publicationAuthenticatedCurrentDecisionFrame(fields);
  assert.notDeepEqual(actual,publicationAuthenticatedCurrentDecisionFrame([...fields.slice(0,20),"other-floor"]));
  assert.throws(() => publicationAuthenticatedCurrentDecisionFrame(fields.slice(0,20)));
});

test("reservation selection binds every private identity and rejects single-field substitutions", () => {
  const where = sql.split("PERFORM 1 FROM public.publication_enqueue_reservation r")[1]!.split(";")[0]!;
  const pairs = [...where.matchAll(/r\.(\w+)=(lease\.\w+|p_\w+)/g)].map(m=>[m[1]!,m[2]!] as const);
  const expected = {tenant_id:"lease.tenant_id",source_outbox_id:"lease.job_id",attempt_id:"p_attempt",
    holder_id:"p_holder",source_fingerprint:"lease.source_fingerprint"};
  assert.deepEqual(Object.fromEntries(pairs),expected);
  const reservation = Object.fromEntries(pairs.map(([key])=>[key,key+"-value"]));
  const inputs = Object.fromEntries(pairs.map(([key,parameter])=>[parameter,reservation[key]!]));
  const matches = (actual:Record<string,string>) => pairs.every(([key,parameter])=>reservation[key]===actual[parameter]);
  assert.ok(matches(inputs));
  for (const [,parameter] of pairs) assert.equal(matches({...inputs,[parameter]:"foreign"}),false,parameter);
});

test("old revisions and held sources are fenced before a reservation and during finalization", () => {
  assert.match(sql,/n\.tenant_id=p_tenant AND n\.outbox_id=p_source AND n\.occurrence_revision=o\.revision/);
  assert.match(sql,/NOT EXISTS \(SELECT FROM public\.event_revision_notice_hold h\s+WHERE h\.tenant_id=n\.tenant_id AND h\.outbox_id=n\.outbox_id\)/);
  assert.match(sql,/scope := public\.seats_publication_worker_source[\s\S]*?NOT public\.seats_publication_revision_open\(NEW\.tenant_id,NEW\.source_outbox_id\)[\s\S]*?RAISE EXCEPTION/);
  assert.match(sql,/BEFORE INSERT ON public\.publication_enqueue_reservation/);
  assert.match(sql,/BEFORE INSERT OR UPDATE OF lease_token_hash,lease_until,holder_id\s+ON public\.messaging_worker_lease/);
  assert.match(sql,/NEW\.revoked_at IS NULL/);
  const finalize = sql.slice(sql.indexOf("CREATE FUNCTION public.seats_finalize_publication_enqueue"));
  const fence = "public.seats_publication_revision_open(lease.tenant_id,lease.job_id)";
  assert.ok(finalize.indexOf("seats_checked_publication_worker_lease") < finalize.indexOf(fence));
  assert.ok(finalize.indexOf(fence) < finalize.indexOf("FROM public.publication_enqueue_reservation"));
  assert.ok(finalize.lastIndexOf(fence) > finalize.indexOf("INSERT INTO public.publication_enqueue_receipt"));
  const open = (revision:number, source:string, activeRevision:number, heldSources:Set<string>) =>
    revision === activeRevision && !heldSources.has(source);
  const held = new Set(["old"]);
  assert.equal(open(3,"old",4,new Set()),false);
  assert.equal(open(4,"old",4,held),false);
  assert.equal(open(4,"new",4,held),true);
});

test("direct finalizer continuation model retains the original receipt after lost commit reply", () => {
  assert.match(sql,/UNIQUE INDEX publication_intent_business_identity ON public\.message_intent\(tenant_id,logical_key\)/);
  assert.match(sql,/UNIQUE INDEX publication_intent_source_identity ON public\.message_intent\(tenant_id,source_outbox_id\)/);
  assert.match(sql,/r\.attempt_id=p_attempt AND i\.source_outbox_id=lease\.job_id\s+AND i\.logical_key=notice->>'logicalKey'/);
  assert.match(sql,/ON CONFLICT DO NOTHING RETURNING i\.intent_id,i\.state INTO stored_id,stored_state;\s+IF NOT FOUND THEN RAISE EXCEPTION/);
  // Model the continuation only, including success whose COMMIT reply was lost.
  // No proof, database or provider is used by this control.
  type Intent = {id:number; source:string; key:string};
  const intents:Intent[] = [{id:1,source:"legacy",key:"old"}];
  const receipts = new Map<string,number>();
  function finalize(attempt:string,source:string,key:string,loseReply=false) {
    const known = intents.find(i => i.id===receipts.get(attempt) && i.source===source && i.key===key);
    if (known) return {id:known.id,created:false};
    if (receipts.has(attempt) || intents.some(i=>i.source===source || i.key===key)) throw Error("reconcile");
    const id = intents.length+1;
    intents.push({id,source,key}); receipts.set(attempt,id);
    if (loseReply) throw Error("unknown commit");
    return {id,created:true};
  }
  assert.throws(()=>finalize("a","source","business",true),/unknown commit/);
  assert.deepEqual(finalize("a","source","business"),{id:2,created:false});
  assert.throws(()=>finalize("b","other","business"),/reconcile/);
  assert.throws(()=>finalize("b","legacy","new"),/reconcile/);
  assert.throws(()=>finalize("a","other","new"),/reconcile/);
  assert.equal(intents.length,2); assert.equal(receipts.size,1);
});

test("integrated queue entry stops before finalization on an existing reservation or revision fence error", async () => {
  const hook = registerHooks({resolve(specifier, context, next) {
    return specifier === "@seats/db" ? {url:"data:text/javascript,export const withTransaction=(pool,fn)=>fn(pool)",shortCircuit:true}
      : next(specifier,context);
  }});
  const {createLocalPublicationConsumer,PublicationReconciliationRequired} = await import("../../../../apps/worker/src/jobs/local-publication.ts")
    .finally(() => hook.deregister());
  const source = "10000000-0000-4000-8000-000000000001", tenant = "10000000-0000-4000-8000-000000000002";
  const original = "10000000-0000-4000-8000-000000000003";
  for (const scenario of ["grant-absent","confirmed","missing","lookup-error","held-conflict","stale-fresh"]) {
    const calls:string[] = [];
    const fence = new Error("Publication revision unavailable; retain for reconciliation");
    const pool = { async query(query:string, args:unknown[]) {
      if (query.startsWith("SET TRANSACTION")) return [];
      if (query.includes("seats_resolve_publication_worker_source")) {
        calls.push("resolve");
        return [{tenant_id:tenant,source_outbox_id:source,recipient_person_id:original}];
      }
      if (query.includes("has_function_privilege")) {
        assert.match(query,/session_user='seats_worker' AND current_user='seats_worker'/);
        calls.push("grant");
        return [{admitted:scenario !== "grant-absent"}];
      }
      if (query.includes("FROM public.seats_read_reserved_enqueue_receipt(")) {
        assert.deepEqual(args,[source,original]);
        calls.push("read");
        if (scenario === "lookup-error") throw fence;
        return scenario === "confirmed" ? [{confirmed_intent_id:tenant}] : [];
      }
      assert.match(query,/seats_prepare_publication_enqueue/); calls.push("prepare");
      assert.equal(args[0],source); assert.notEqual(args[1],original);
      if (scenario === "held-conflict" || scenario === "stale-fresh") throw fence;
      return [{tenant_id:tenant,attempt_id:original,outcome:"reconcile_required",intent_id:null,intent_state:null}];
    }} as unknown as Pool;
    const consume = createLocalPublicationConsumer(pool,"test","http://127.0.0.1:20234",{
      holderId:"test", transport:{timeoutMs:500,witnessKeyId:original,witnessKey:new Uint8Array(32)},
      async finalizePrepared(){assert.fail("queue replay reached finalization");},
      async dispatchCommitted(){assert.fail("queue replay reached dispatch");},
    });
    const fenced = scenario === "held-conflict" || scenario === "stale-fresh";
    await assert.rejects(consume(source),error => {
      if (fenced) return error === fence;
      assert.ok(error instanceof PublicationReconciliationRequired);
      assert.deepEqual(error.receipt,scenario === "confirmed" ? {outcome:"confirmed_enqueue",intentId:tenant} : {outcome:"unresolved"});
      if (scenario === "lookup-error") assert.equal(error.cause,fence);
      return true;
    });
    assert.deepEqual(calls,["resolve","prepare",...(fenced ? [] : scenario === "grant-absent" ? ["grant"] : ["grant","read"])]);
  }
});

test("confirmed enqueue lookup is separately held and requires the original source, attempt and receipt", () => {
  const custody = sql.split("AS $custody$")[1]!.split("$custody$")[0]!;
  assert.match(custody,/SELECT r\.holder_id INTO original_holder FROM public\.publication_enqueue_reservation r/);
  for (const predicate of ["r.tenant_id=(scope->>'tenant')::uuid","r.source_outbox_id=p_source",
    "r.attempt_id=p_original_attempt","r.source_fingerprint=scope->>'fingerprint'","p_source,p_original_attempt,original_holder"]) {
    assert.ok(custody.includes(predicate),predicate);
  }
  assert.doesNotMatch(custody,/\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i);
  assert.match(sql,/REVOKE ALL ON FUNCTION public\.seats_read_reserved_enqueue_receipt\(uuid,uuid\) FROM PUBLIC,seats_app,seats_worker/);
  const lookup = sql.split("AS $lookup$")[1]!.split("$lookup$")[0]!;
  assert.match(lookup,/public\.seats_publication_worker_source\(NULL,p_source\)[\s\S]*?NOT public\.seats_publication_revision_open\(source_tenant,p_source\)[\s\S]*?RAISE EXCEPTION[\s\S]*?RETURN QUERY SELECT i\.intent_id/);
  for (const condition of ["c.tenant_id=r.tenant_id","c.attempt_id=r.attempt_id","i.tenant_id=c.tenant_id","i.intent_id=c.intent_id",
    "r.tenant_id=source_tenant","r.source_outbox_id=p_source","r.attempt_id=p_attempt",'r.holder_id COLLATE "C"=p_holder',
    "r.source_fingerprint=scope->>'fingerprint'","i.source_outbox_id=r.source_outbox_id"]) assert.ok(lookup.includes(condition),condition);
  assert.doesNotMatch(lookup,/\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i);
  assert.match(sql,/REVOKE ALL ON FUNCTION public\.seats_lookup_publication_enqueue_receipt\(uuid,uuid,text\) FROM PUBLIC,seats_app,seats_worker/);
});
