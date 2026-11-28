/** Static schema-contract tests plus SQL bodies for a separately authorized,
 * exact-target PostgreSQL check. Importing/running this file opens no DB/pool,
 * reads no env/credentials, provisions nothing and makes no runtime/RLS claim.
 * SQL cases below are NOTRUN until the integration step records actual target/roles/fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const raw=readFileSync(new URL("../migrations/0021_publication_producer_configuration.sql",import.meta.url),"utf8");
const sql=raw.replace(/--[^\n]*/g,"");
const configurationSql=sql.slice(0,sql.indexOf("DO $producer_owner$"));
const rpcSql=sql.slice(sql.indexOf("CREATE FUNCTION public.seats_read_producer_prior_submission"));
const source=readFileSync(new URL("../../../apps/api/src/dispatch/stored-source-config.ts",import.meta.url),"utf8");

test("producer21 adds one tenant-scoped immutable source/configuration record without policy values",()=>{
  // what_bug_this_catches: a migration installs a guessed retention duration or rewrites legacy facts.
  assert.equal((sql.match(/CREATE TABLE/g)??[]).length,1);
  assert.match(sql,/CREATE TABLE public\.dispatch_publication_producer_configuration/);
  assert.doesNotMatch(configurationSql,/\b(?:DEFAULT|INSERT|UPDATE|DELETE|CREATE ROLE|CREATE FUNCTION)\b/i);
  assert.match(sql,/UNIQUE \(tenant_id,occurrence_id,config_revision\)/);
  for(const n of ["configuration_revision","config_revision","config_authority_ref","fixture_ref","source_authority_ref","matrix_revision"])
    assert.ok(sql.includes(`btrim(${n})<>''`),n);
  assert.match(sql,/source_input_version integer NOT NULL CHECK \(source_input_version>=1\)/);
  assert.match(sql,/source_revision integer NOT NULL CHECK \(source_revision>=1\)/);
  assert.doesNotMatch(sql,/10800000|3 hours|interval\s+'/i);
});
test("producer21 requires separate accepted contact identity/version and finite explicit interval",()=>{
  // what_bug_this_catches: timing grace or ride-policy acceptance is silently reused for contact expiry.
  assert.match(sql,/contact_policy_digest text NOT NULL CHECK \(contact_policy_digest ~ '\^\[0-9a-f\]\{64\}\$'\)/);
  assert.match(sql,/contact_policy_id='seats\.assignment-contact'/);
  assert.match(sql,/contact_policy_version integer NOT NULL CHECK \(contact_policy_version>=1\)/);
  assert.match(sql,/FOREIGN KEY \(tenant_id,contact_policy_digest\) REFERENCES public\.dispatch_policy_acceptance\(tenant_id,policy_digest\)/);
  assert.match(sql,/isfinite\(effective_from\) AND isfinite\(effective_to\) AND effective_from<effective_to/);
  assert.doesNotMatch(sql,/timing_validity_grace|timing_ready|contact_window.*DEFAULT/);
});
test("producer21 inherits forced tenant isolation and grants exactly app SELECT",()=>{
  // what_bug_this_catches: source configuration becomes a new acceptance/config writer for members or workers.
  assert.match(sql,/ENABLE ROW LEVEL SECURITY/);assert.match(sql,/FORCE ROW LEVEL SECURITY/);
  assert.match(sql,/USING \(tenant_id=NULLIF\(current_setting\('seats\.tenant_id',true\),''\)::uuid\)/);
  assert.match(sql,/REVOKE ALL ON public\.dispatch_publication_producer_configuration FROM PUBLIC,seats_app,seats_worker,seats_publication_worker/);
  const grants=[...configurationSql.matchAll(/GRANT ([^;]+);/g)].map(m=>m[1]);
  assert.deepEqual(grants,["SELECT ON public.dispatch_publication_producer_configuration TO seats_app"]);
  assert.doesNotMatch(configurationSql,/BYPASSRLS|DISABLE ROW LEVEL SECURITY|NO FORCE|GRANT.*(?:INSERT|UPDATE|DELETE|EXECUTE)/i);
});
test("config reader/provisioner source retains purpose, acceptance and original-owner transaction boundaries",()=>{
  assert.match(source,/recheckCurrentPurpose\(boundTx,grant,purpose\)/);
  assert.match(source,/actualTx!==boundTx/);
  assert.match(source,/grant\.purpose!=="publish-plan"/);
  assert.match(source,/grant\.purpose!=="calendar-read"/);
  assert.match(source,/purpose:grant\.purpose/);
  assert.match(source,/context_written_in_this_transaction!==true/);
  assert.match(source,/c\.xmin::text=\(txid_current\(\)%4294967296\)::text/);
  assert.match(source,/canonicalDigest\(r\)!==p\.digest/);
  assert.match(source,/"policy_id,post_last_promised_leg_ms,version"/);
  assert.match(source,/"content_version,minor_leader_designations,policy_id,post_last_promised_leg_ms,version"/);
  assert.match(source,/r\.content_version!=="minor-leader-designations-v1"/);
  assert.match(source,/subjects\.has\(d\.subjectPersonId/);
  assert.match(source,/minorLeaderDesignations:last\.designations===null\?null:Object\.freeze/);
  assert.doesNotMatch(source,/INSERT INTO public\.dispatch_policy_acceptance/);
  // Readers use app SELECT, never expand UPDATE grants merely for row locking.
  const reader=source.slice(source.indexOf("export const STORED_PRODUCER_CONFIGURATION_SQL"),source.indexOf("export interface StoredProducerConfigurationProvisioningInput"))
    .replace(/\/\*[\s\S]*?\*\//g,"");
  assert.doesNotMatch(reader,/FOR SHARE|FOR UPDATE|SET ROLE|new Pool|BEGIN|COMMIT/);
});
test("producer RPC keeps exact19 six-argument minimal historical projection and full uncertainty",()=>{
  // what_bug_this_catches: one accepted attempt/status is cherry-picked or raw private intent params escape to a current producer.
  assert.match(rpcSql,/p_tenant uuid,p_occurrence uuid,p_source uuid,p_plan uuid,p_recipient uuid,p_audience text/);
  const returns=rpcSql.match(/RETURNS TABLE\(([\s\S]*?)\)\s*LANGUAGE/)?.[1];assert.ok(returns);
  assert.deepEqual(returns.split(",").map(s=>s.trim().split(/\s+/)[0]),[
    "intent_id","intent_state","intent_source","intent_plan","intent_occurrence","intent_recipient","intent_logical_key","intent_purpose",
    "delivery_class","template_id","intent_template_version","intent_params_match","revision_pins","pinned_locale","intent_subject_revision",
    "intent_assignment","attempt_id","attempt_intent","client_ref","provider_sid","attempt_state"]);
  assert.match(rpcSql,/\(i\.params=n\.params\)/);assert.match(rpcSql,/i\.assignment_id::text/);
  assert.match(rpcSql,/JOIN public\.delivery_attempt a ON a\.tenant_id=i\.tenant_id AND a\.intent_id=i\.intent_id/);
  for(const pin of ["n.tenant_id=p_tenant","n.occurrence_id=p_occurrence","n.outbox_id=p_source","n.plan_id=p_plan",
    "n.recipient_person_id=p_recipient","n.recipient_audience=p_audience"])assert.ok(rpcSql.includes(pin),pin);
  const projection=rpcSql.slice(rpcSql.indexOf("RETURN QUERY"),rpcSql.indexOf("\nEND;",rpcSql.indexOf("RETURN QUERY")));
  assert.ok(projection.includes("FROM public.dispatch_publication_notice"));
  assert.doesNotMatch(projection,/\bLIMIT\b|DISTINCT|state\s*(?:=|IN)|COALESCE|FOR SHARE|FOR UPDATE/i);
  assert.doesNotMatch(returns,/params(?:\s|,)|payload|body|contact|phone|token|lease|hash|key_material/i);
});
test("historical RPC owner is fixed minimal SELECT-only, isolated, and app execution stays trusted server DATA",()=>{
  // what_bug_this_catches: app obtains messaging table reads, worker receives producer EXECUTE, or owner bypasses tenant isolation.
  assert.match(sql,/CREATE ROLE seats_publication_producer NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION/);
  assert.match(sql,/pg_auth_members WHERE roleid=r\.oid OR member=r\.oid/);
  assert.match(sql,/has_schema_privilege\(r\.oid,'public','CREATE'\)/);
  assert.match(sql,/NOT c\.relrowsecurity OR NOT c\.relforcerowsecurity/);
  assert.match(sql,/CREATE POLICY message_intent_producer_read ON public\.message_intent FOR SELECT TO seats_publication_producer/);
  assert.match(sql,/CREATE POLICY delivery_attempt_producer_read ON public\.delivery_attempt FOR SELECT TO seats_publication_producer/);
  assert.match(rpcSql,/SECURITY DEFINER SET search_path=pg_catalog,pg_temp/);
  assert.match(rpcSql,/session_user<>'seats_app'/);assert.match(rpcSql,/current_user<>'seats_publication_producer'/);
  assert.match(rpcSql,/current_setting\('transaction_isolation'\)<>'read committed'/);
  assert.match(rpcSql,/current_setting\('seats\.tenant_id',true\) IS DISTINCT FROM p_tenant::text/);
  assert.match(rpcSql,/m\.person_id::text=current_setting\('seats\.actor_id',true\)/);
  assert.match(rpcSql,/m\.capabilities @> ARRAY\['member','super-leader'\]::text\[\]/);
  assert.ok(rpcSql.indexOf("pg_advisory_xact_lock")<rpcSql.indexOf("IF NOT EXISTS(SELECT 1 FROM public.membership"));
  assert.match(rpcSql,/hashtextextended\('seats-current-authority-v1',0\)/);
  assert.match(rpcSql,/REVOKE ALL ON FUNCTION[\s\S]*FROM PUBLIC,seats_worker,seats_publication_worker/);
  assert.match(rpcSql,/GRANT EXECUTE ON FUNCTION[\s\S]*TO seats_app;/);
  assert.match(raw,/GUC tenant\/actor \+ membership are NOT authentication/);
  assert.match(raw,/before AND after this call/);
  const grants=[...sql.matchAll(/GRANT ([\s\S]*?);/g)].map(m=>m[1]!);
  assert.ok(grants.every(g=>g.startsWith("SELECT") || g.startsWith("USAGE ON SCHEMA public") || g.startsWith("EXECUTE ON FUNCTION")));
  assert.doesNotMatch(grants.join("\n"),/SELECT[\s\S]*ON public\.(?:message_intent|delivery_attempt) TO seats_(?:app|worker|publication_worker)/);
  assert.doesNotMatch(sql,/GRANT UPDATE|FOR SHARE|FOR UPDATE/);
});

/** Bodies require a separately authorized transaction with a named synthetic
 * fixture installed by its owner. No source fallback and no hidden CREATE/DROP.
 * Bound parameters: $1 tenant, $2 occurrence, $3 configuration revision;
 * $4 other tenant for foreign-context checks. All mutation cases require owner
 * caller SAVEPOINT + expected SQLSTATE + ROLLBACK TO; no statement commits.
 */
export const PRODUCER_CONFIGURATION_SQL_CASES=Object.freeze({
  catalog:`SELECT c.relrowsecurity,c.relforcerowsecurity,
    has_table_privilege('seats_app',c.oid,'SELECT') AS app_select,
    has_table_privilege('seats_app',c.oid,'INSERT') AS app_insert,
    has_table_privilege('seats_app',c.oid,'UPDATE') AS app_update,
    has_table_privilege('seats_app',c.oid,'DELETE') AS app_delete,
    has_table_privilege('seats_worker',c.oid,'SELECT') AS worker_select,
    has_table_privilege('seats_publication_worker',c.oid,'SELECT') AS publication_worker_select
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname='dispatch_publication_producer_configuration'`,
  selectedTenant:`SELECT k.configuration_revision,k.contact_policy_digest,k.contact_policy_version,
    a.policy_content,a.accepted_by::text,a.accepted_at::text,k.effective_from::text,k.effective_to::text
    FROM public.dispatch_publication_producer_configuration k
    JOIN public.dispatch_policy_acceptance a ON a.tenant_id=k.tenant_id AND a.policy_digest=k.contact_policy_digest
    WHERE k.tenant_id=$1::uuid AND k.occurrence_id=$2::uuid AND k.configuration_revision=$3`,
  foreignContext:`SELECT count(*)::integer AS visible FROM public.dispatch_publication_producer_configuration
    WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND configuration_revision=$3`,
  missingContext:`SELECT count(*)::integer AS visible FROM public.dispatch_publication_producer_configuration`,
  denyAppUpdate:`UPDATE public.dispatch_publication_producer_configuration SET configuration_revision=configuration_revision
    WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND configuration_revision=$3`,
  denyAppDelete:`DELETE FROM public.dispatch_publication_producer_configuration
    WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND configuration_revision=$3`,
  duplicateOwnerInsert:`INSERT INTO public.dispatch_publication_producer_configuration SELECT *
    FROM public.dispatch_publication_producer_configuration WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND configuration_revision=$3`,
  invalidIntervalOwnerInsert:`INSERT INTO public.dispatch_publication_producer_configuration
    SELECT tenant_id,occurrence_id,configuration_revision||':invalid-interval',config_revision||':invalid-interval',config_authority_ref,
      source_input_version,fixture_ref,source_authority_ref,source_revision,qualification,matrix_revision,
      contact_policy_digest,contact_policy_id,contact_policy_version,effective_from,effective_from
    FROM public.dispatch_publication_producer_configuration WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND configuration_revision=$3`,
  missingAcceptanceOwnerInsert:`INSERT INTO public.dispatch_publication_producer_configuration
    SELECT tenant_id,occurrence_id,configuration_revision||':missing-acceptance',config_revision||':missing-acceptance',config_authority_ref,
      source_input_version,fixture_ref,source_authority_ref,source_revision,qualification,matrix_revision,
      $4::text,contact_policy_id,contact_policy_version,effective_from,effective_to
    FROM public.dispatch_publication_producer_configuration WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND configuration_revision=$3`,
  preservation:`SELECT k.tenant_id::text,k.occurrence_id::text,k.configuration_revision,
    md5(row_to_json(k)::text) AS configuration_bytes FROM public.dispatch_publication_producer_configuration k ORDER BY 1,2,3`,
});
export const PRODUCER_CONFIGURATION_SQL_EXPECTATIONS=Object.freeze({
  catalog:"one row; forced RLS true; app SELECT true; all app writes false; both workers SELECT false",
  selectedTenant:"one exact preprovisioned accepted synthetic test-only configuration; content hash/version/interval checked by reader",
  foreignContext:"actual app LOGIN with other tenant transaction context: visible=0",
  missingContext:"actual app LOGIN with no tenant context: visible=0",
  denyAppUpdate:"42501; no row bytes changed",denyAppDelete:"42501; no row bytes changed",
  duplicateOwnerInsert:"23505 then rollback to savepoint",invalidIntervalOwnerInsert:"23514 then rollback to savepoint",
  missingAcceptanceOwnerInsert:"23503 after $4 digest has been proved absent for tenant, then rollback to savepoint",
  preservation:"same exact before/after bytes after each rollback; all unrelated preexisting tables also require D71 existing preservation projection",
});

/** The owner of the separately authorized fixture binds the SAME six actual
 * source keys. Run using genuine seats_app LOGIN plus actual server request/
 * purpose before+after checks; raw SQL GUCs are deliberately not an identity test.
 * Member-only, absent actor, cross-tenant and alternate LOGIN cases are separate
 * sessions/transactions. Owner fixture mutations roll back to savepoints, with
 * exact19 many-assignment/superseded/failed/ambiguous cases explicitly prepared.
 */
export const PRODUCER_PRIOR_SUBMISSION_SQL_CASES=Object.freeze({
  catalog:`SELECT p.prosecdef,p.proconfig,r.rolname,r.rolcanlogin,r.rolinherit,r.rolsuper,r.rolbypassrls,
    r.rolcreatedb,r.rolcreaterole,r.rolreplication,
    pg_catalog.has_function_privilege('seats_app',p.oid,'EXECUTE') AS app_execute,
    pg_catalog.has_function_privilege('seats_worker',p.oid,'EXECUTE') AS worker_execute,
    pg_catalog.has_function_privilege('seats_publication_worker',p.oid,'EXECUTE') AS publication_worker_execute,
    pg_catalog.has_schema_privilege(r.oid,'public','CREATE') AS owner_schema_create,
    EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid) AS owner_memberships
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles r ON r.oid=p.proowner
    WHERE p.oid='public.seats_read_producer_prior_submission(uuid,uuid,uuid,uuid,uuid,text)'::regprocedure`,
  privateAcl:`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
    pg_catalog.has_table_privilege('seats_app',c.oid,'SELECT') AS app_select,
    pg_catalog.has_table_privilege('seats_worker',c.oid,'SELECT') AS worker_select,
    pg_catalog.has_table_privilege('seats_publication_producer',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS owner_write,
    pg_catalog.has_any_column_privilege('seats_publication_producer',c.oid,'SELECT') AS owner_column_select
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname IN ('message_intent','delivery_attempt') ORDER BY c.relname`,
  exactHistory:`SELECT * FROM public.seats_read_producer_prior_submission($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::text)`,
  noPrivateProjection:`SELECT pg_catalog.pg_get_function_result(
    'public.seats_read_producer_prior_submission(uuid,uuid,uuid,uuid,uuid,text)'::regprocedure) AS result_shape`,
  wrongSource:`SELECT * FROM public.seats_read_producer_prior_submission($1::uuid,$2::uuid,$7::uuid,$4::uuid,$5::uuid,$6::text)`,
  wrongRecipient:`SELECT * FROM public.seats_read_producer_prior_submission($1::uuid,$2::uuid,$3::uuid,$4::uuid,$7::uuid,$6::text)`,
  denyDirectAppIntent:`SELECT params FROM public.message_intent WHERE tenant_id=$1::uuid`,
  denyDirectAppAttempt:`SELECT provider_sid FROM public.delivery_attempt WHERE tenant_id=$1::uuid`,
  preservedHistory:`SELECT i.tenant_id::text,i.intent_id::text,md5(row_to_json(i)::text) AS intent_bytes,
    a.attempt_id::text,md5(row_to_json(a)::text) AS attempt_bytes
    FROM public.message_intent i LEFT JOIN public.delivery_attempt a ON a.tenant_id=i.tenant_id AND a.intent_id=i.intent_id
    WHERE i.tenant_id=$1::uuid AND i.source_outbox_id=$3::uuid ORDER BY i.intent_id,a.attempt_id`,
});
export const PRODUCER_PRIOR_SUBMISSION_SQL_EXPECTATIONS=Object.freeze({
  catalog:"one fixed trusted NOLOGIN/NOINHERIT/NOSUPERUSER/NOBYPASSRLS/NOCREATEDB/NOCREATEROLE/NOREPLICATION owner; no memberships/schema CREATE; definer+fixed path; app execute true; both workers false; inspect PUBLIC ACL separately",
  privateAcl:"two forced-RLS rows; both application and ordinary worker whole-table SELECT false; owner column SELECT true and all owner writes false",
  exactHistory:"exact fixture intent/attempt rows, including every failed/ambiguous attempt and superseded intent unchanged; nullable intent_assignment stays null for actual many-assignment source; source/recipient/params/pins checked upstream; DATA only",
  noPrivateProjection:"exact21-column declared projection; no raw intent params/body/contact/key/lease token",
  wrongSource:"0 rows for proved different source; never prior history for another source",
  wrongRecipient:"0 rows for proved different recipient; never prior history for another recipient",
  deniedContexts:"run exactHistory in worker/owner LOGIN, repeatable-read, absent/foreign tenant, absent actor and member-only actor sessions: 42501; require rollback; SQL GUC labels alone cannot claim authenticated server request",
  denyDirectAppIntent:"actual seats_app LOGIN:42501",denyDirectAppAttempt:"actual seats_app LOGIN:42501",
  mutationContention:"separate real writer Tx takes canonical authority mutex before changing membership/source/intent/attempt; reader waits then observes post-commit current state under READ COMMITTED; rollback/preservation and upstream original grant rechecks required",
  preservedHistory:"owner-only before/after exact byte projection remains identical across each refused/read-only call and fixture rollback; this internal checksum is not provider proof",
});
test("historical PostgreSQL bodies require actual ACL/context/uncertainty/contention and preservation evidence",()=>{
  assert.match(PRODUCER_PRIOR_SUBMISSION_SQL_CASES.catalog,/has_function_privilege/);
  assert.match(PRODUCER_PRIOR_SUBMISSION_SQL_CASES.privateAcl,/has_any_column_privilege/);
  assert.match(PRODUCER_PRIOR_SUBMISSION_SQL_CASES.exactHistory,/\$6::text/);
  assert.match(PRODUCER_PRIOR_SUBMISSION_SQL_EXPECTATIONS.exactHistory,/every failed\/ambiguous attempt and superseded/);
  assert.match(PRODUCER_PRIOR_SUBMISSION_SQL_EXPECTATIONS.deniedContexts,/SQL GUC labels alone/);
  assert.match(PRODUCER_PRIOR_SUBMISSION_SQL_EXPECTATIONS.mutationContention,/reader waits then observes post-commit/);
  for(const body of Object.values(PRODUCER_PRIOR_SUBMISSION_SQL_CASES))assert.doesNotMatch(body,/\b(?:BEGIN|COMMIT|CREATE DATABASE|DROP DATABASE|SET ROLE)\b/);
});
test("deferred PostgreSQL bodies carry meaningful positive, denial, rollback and preservation obligations",()=>{
  assert.match(PRODUCER_CONFIGURATION_SQL_CASES.catalog,/relforcerowsecurity/);
  assert.match(PRODUCER_CONFIGURATION_SQL_CASES.selectedTenant,/JOIN public\.dispatch_policy_acceptance/);
  assert.match(PRODUCER_CONFIGURATION_SQL_CASES.invalidIntervalOwnerInsert,/effective_from,effective_from/);
  assert.match(PRODUCER_CONFIGURATION_SQL_EXPECTATIONS.missingAcceptanceOwnerInsert,/23503/);
  assert.match(PRODUCER_CONFIGURATION_SQL_EXPECTATIONS.preservation,/before\/after bytes/);
  for(const body of Object.values(PRODUCER_CONFIGURATION_SQL_CASES))assert.doesNotMatch(body,/BEGIN|COMMIT|CREATE DATABASE|DROP DATABASE|SET ROLE/);
});
