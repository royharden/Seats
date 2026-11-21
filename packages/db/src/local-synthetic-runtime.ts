/** Server-only disposable LOCAL source attestation. No client DTO grants authority.
 * A privileged, read-only bootstrap probe verifies the actual cluster once; no
 * owner credential or connection is retained. Each consumer rechecks its actual
 * application transaction and copied configuration validity window. It does NOT
 * verify a current stored source lease/revocation or canonical purpose/Tx handle. This grants no member purpose.
 */
import {databaseTimestampMicros} from "../../shared/src/database-clock.ts";
export interface RuntimeIdentityQuery {
 query(text: string): Promise<{rows: readonly Record<string, unknown>[]}>
}
export interface SyntheticSourceScope {
 readonly tenantId: string;
 readonly fixtureRef: string;
 readonly authorityRef: string;
 readonly sourceRevision: number;
}
export interface LocalSyntheticTarget {
 readonly database: string;
 readonly databaseOid: string;
 readonly systemIdentifier: string;
 readonly login: "seats_app" | "seats_worker";
}
/** Server-selected qualification profile, never a caller's owner-role string.
 * Both profiles still require actual original LOGIN/effective/superuser SQL and
 * the same target/application identity. A profile does not admit a source. */
export type LocalSyntheticOwnerProfile = "legacy-t6-owner-v1" | "controls-t8-owner-v1";
export function localSyntheticOwnerLogin(profile:LocalSyntheticOwnerProfile):"seats_t6_owner"|"seats_t8_controls_owner" {
 switch(profile){
  case "legacy-t6-owner-v1":return "seats_t6_owner";
  case "controls-t8-owner-v1":return "seats_t8_controls_owner";
  default:throw unavailable();
 }
}
declare const localRuntimeBrand: unique symbol;
export interface VerifiedLocalSyntheticRuntime { readonly [localRuntimeBrand]: true }
interface Sealed {
 readonly target: Readonly<LocalSyntheticTarget>;
 readonly scope: Readonly<SyntheticSourceScope>;
 readonly serverAddress: string;
 readonly validFrom: bigint;
 readonly validUntil: bigint;
}
const issued=new WeakMap<object,Sealed>();
const unavailable=()=>new Error("Local synthetic source unavailable.");
const identitySQL=`SELECT current_database()::text AS database,session_user::text AS login,
 current_user::text AS effective,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,
 inet_server_addr()::text AS address,inet_server_port() AS port,
 (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS superuser,
 (SELECT rolbypassrls FROM pg_roles WHERE rolname=session_user) AS bypass,
 extract(epoch FROM clock_timestamp())*1000 AS now_ms
 WHERE EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolcanlogin)`;
const ownerIdentitySQL=identitySQL.replace("extract(epoch", "(SELECT system_identifier::text FROM pg_control_system()) AS system_identifier,extract(epoch");
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const exactScope=(a:SyntheticSourceScope,b:SyntheticSourceScope)=>a.tenantId===b.tenantId && a.fixtureRef===b.fixtureRef && a.authorityRef===b.authorityRef && a.sourceRevision===b.sourceRevision;
function rowNow(row:Record<string,unknown>):bigint {
 const value=row.now_ms;
 // PostgreSQL numeric is returned as text by the real pg transport. Preserve
 // its exact milliseconds-with-microsecond-fraction instead of coercing it to a
 // floating epoch value. Integral numeric legacy protocol fixtures remain exact.
 if(typeof value==="number"&&!Number.isSafeInteger(value))throw unavailable();
 if(typeof value!=="number"&&typeof value!=="string")throw unavailable();
 const match=/^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(String(value));if(!match)throw unavailable();
 const fraction=(match[3]??"").replace(/0+$/,"");if(fraction.length>3)throw unavailable();
 const magnitude=BigInt(match[2]!)*1000n+BigInt(fraction.padEnd(3,"0")||"0");
 return match[1]==="-"?-magnitude:magnitude;
}
function instantISO(value:bigint):string {
 // Floor at the containing millisecond, including negative epochs, then emit
 // all actual microseconds. Whole milliseconds keep the existing ISO spelling.
 let milliseconds=value/1000n,remainder=value%1000n;
 if(remainder<0n){milliseconds--;remainder+=1000n;}
 const base=new Date(Number(milliseconds)).toISOString();
 if(remainder===0n)return base;
 return base.replace(/\.(\d{3})Z$/,(_,ms:string)=>`.${ms}${remainder.toString().padStart(3,"0")}Z`);
}
function applicationIdentity(row:Record<string,unknown>,s:Sealed):boolean {
 const now=rowNow(row);
 return row.database===s.target.database && row.oid===s.target.databaseOid
  && row.login===s.target.login && row.effective===s.target.login
  && row.address===s.serverAddress && row.port===5432 && row.superuser===false && row.bypass===false
  && now>=s.validFrom && now<s.validUntil;
}
/** Called ONLY by the local server composition after its owned-target guard.
 * ownerProbe and applicationProbe must connect to the SAME explicitly selected
 * loopback database URL/cluster; SQL verifies their actual server/OID identities.
 * Test doubles belong only to protocol tests, never the mounted composition.
 */
export async function attestLocalSyntheticRuntime(input:{
 environment: "local"|"test"|"production";
 databaseURL: string;
 /** Omission preserves the pre-existing T6-only API. Controls owner requires
  * explicit selection; it is never discovered from an observed role or label. */
 ownerProfile?: LocalSyntheticOwnerProfile;
 target: LocalSyntheticTarget;
 scope: SyntheticSourceScope;
 validFrom: string;
 validUntil: string;
 ownerProbe: RuntimeIdentityQuery;
 applicationProbe: RuntimeIdentityQuery;
}):Promise<VerifiedLocalSyntheticRuntime>{
 try{
  // Snapshot every input and method/receiver before the first external await.
  // A mutable options object or probe cannot swap authority during owner SQL.
  const {environment,databaseURL,ownerProbe,applicationProbe}=input;
  const ownerQuery=ownerProbe.query,applicationQuery=applicationProbe.query;
  const ownerLogin=localSyntheticOwnerLogin(input.ownerProfile===undefined?"legacy-t6-owner-v1":input.ownerProfile);
  const target=Object.freeze({...input.target}),scope=Object.freeze({...input.scope});
  const validFrom=databaseTimestampMicros(input.validFrom),validUntil=databaseTimestampMicros(input.validUntil);
  const url=new URL(databaseURL);
  if(!["local","test"].includes(environment) || !["postgres:","postgresql:"].includes(url.protocol)
   || !["127.0.0.1","[::1]"].includes(url.hostname) || !/^\d+$/.test(url.port) || Number(url.port)<20000 || Number(url.port)>29999
   || decodeURIComponent(url.pathname.slice(1))!==target.database || decodeURIComponent(url.username)!==target.login
   || url.hash || url.search || !/^[a-z][a-z0-9_]*_scratch_[a-z0-9_]+$/.test(target.database)
   || !/^[1-9][0-9]*$/.test(target.databaseOid) || !/^[1-9][0-9]*$/.test(target.systemIdentifier)
   || !["seats_app","seats_worker"].includes(target.login)
   || !uuid.test(scope.tenantId) || !scope.fixtureRef.trim() || !scope.authorityRef.trim()
   || !Number.isSafeInteger(scope.sourceRevision) || scope.sourceRevision<1
   || validFrom===null || validUntil===null || validUntil<=validFrom)throw unavailable();
  // The privileged probe reads identity only. Do not grant pg_control_system to app/worker.
  const owner=(await ownerQuery.call(ownerProbe,ownerIdentitySQL)).rows;
  if(owner.length!==1)throw unavailable();const o=owner[0]!;
  if(o.database!==target.database || o.oid!==target.databaseOid || o.system_identifier!==target.systemIdentifier
   || o.login!==ownerLogin || o.effective!==ownerLogin || o.superuser!==true
   || typeof o.address!=="string" || !o.address || o.port!==5432
   || rowNow(o)<validFrom || rowNow(o)>=validUntil)throw unavailable();
  const sealed:Sealed=Object.freeze({target,scope,validFrom,validUntil,serverAddress:o.address});
  const app=(await applicationQuery.call(applicationProbe,identitySQL)).rows;
  if(app.length!==1 || !applicationIdentity(app[0]!,sealed))throw unavailable();
  const context=Object.freeze({}) as VerifiedLocalSyntheticRuntime;issued.set(context,sealed);return context;
 }catch{throw unavailable();}
}
/** Canonical member/worker guards remain mandatory at the caller. No authority is
 * inferred from a qualification label, cloned token or a matching business DTO. */
export interface LocalSyntheticValidityObservation {
 readonly observedAt: string;
 readonly validFrom: string;
 readonly validUntil: string;
}
/** Factual validity metadata from the private server seal AFTER actual current
 * DB identity/scope/window check. This DTO confers no authority; each consumer
 * still checks current stored source/revocation and its original session or job
 * purpose in the same Tx, then compares all bounds at the common final DB clock.
 */
export async function observeLocalSyntheticSource(context:unknown,tx:RuntimeIdentityQuery,scope:SyntheticSourceScope):Promise<Readonly<LocalSyntheticValidityObservation>|null>{
 try{
  if(!context || typeof context!=="object")return null;
  const selected=Object.freeze({...scope}),query=tx.query;
  const s=issued.get(context);if(!s || !exactScope(s.scope,selected))return null;
  const rows=(await query.call(tx,identitySQL)).rows;
  if(rows.length!==1 || !applicationIdentity(rows[0]!,s))return null;
  return Object.freeze({observedAt:instantISO(rowNow(rows[0]!)),
   validFrom:instantISO(s.validFrom),validUntil:instantISO(s.validUntil)});
 }catch{return null;}
}
export async function allowsLocalSyntheticSource(context:unknown,tx:RuntimeIdentityQuery,scope:SyntheticSourceScope):Promise<boolean>{
 return (await observeLocalSyntheticSource(context,tx,scope))!==null;
}
