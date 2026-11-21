import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const read=(file:string)=>readFileSync(new URL("../sql/"+file,import.meta.url),"utf8");
const sql=read("proposed-retained-own-history.sql");
const probe=read("retained-own-history-rollback-control.sql");
const functions=sql.split("CREATE FUNCTION public.");
test("both protected read contracts have the exact argument and result order consumed by the reader",()=>{
 assert.equal(functions.length,3);
 const compact=(s:string)=>s.replace(/\s+/g,"");
 assert.ok(compact(functions[1]!).startsWith("seats_select_retained_own_history(p_sessionuuid,p_useruuid,p_tenantuuid,p_subjectuuid,p_accountuuid,p_datedate)RETURNSTABLE(tenant_iduuid,subject_iduuid,account_iduuid,read_datedate,source_epochuuid,policy_versioninteger,policyjsonb,watermarkbigint,complete_throughbigint)"));
 assert.ok(compact(functions[2]!).startsWith("seats_read_retained_own_leg_revisions(p_sessionuuid,p_useruuid,p_tenantuuid,p_subjectuuid,p_accountuuid,p_datedate,p_epochuuid,p_versioninteger,p_watermarkbigint)RETURNSTABLE(tenant_iduuid,subject_iduuid,account_iduuid,read_datedate,source_epochuuid,policy_versioninteger,watermarkbigint,complete_throughbigint,revision_countinteger,revisionsjsonb)"));
});
test("selection requires locked own basis, live attachment, effective policy and a complete producer epoch",()=>{
 for(const text of ["lock_own_basis(","seats_read_own_assisted_history_attachment(","lock_effective_policy(","lock_display_head(","head.projection_epoch IS DISTINCT FROM head.source_epoch","head.complete_through IS DISTINCT FROM head.watermark","clock_timestamp()>=basis.valid_until"]) assert.ok(functions[1]!.includes(text));
 assert.ok(!/GRANT\s+(?:EXECUTE|SELECT)|CREATE ROLE/i.test(sql));
});
test("every source revision contributes to the manifest before a batch can be returned",()=>{
 const batch=functions[2]!;
 for(const text of ["count(DISTINCT r.event_id)","count(DISTINCT r.sequence)","extract(isodow","jsonb_typeof(r.payload","manifest IS DISTINCT FROM head.manifest_sha256","n IS DISTINCT FROM head.revision_count","expired.pickup","WHEN expired.weekly THEN 'removed'","to_jsonb(last_sel) IS DISTINCT FROM to_jsonb(sel)"]) assert.ok(batch.includes(text),text);
 assert.ok(batch.indexOf("INTO n,valid,batch,manifest")<batch.indexOf("SELECT * INTO STRICT last_sel"));
 assert.ok(batch.indexOf("SELECT * INTO STRICT last_sel")<batch.indexOf("RETURN QUERY"));
});
test("restricted-target fixture checks exact prefix and negative selectors then rolls back",()=>{
 assert.ok(probe.includes("SELECT * INTO STRICT got"));
 for(const term of ["expected_revisions","former_session","other_ward","d-1","m-1"])assert.ok(probe.includes(term));
 assert.ok(probe.trimEnd().endsWith("ROLLBACK;"));assert.doesNotMatch(probe,/^COMMIT\s*;/im);
});
