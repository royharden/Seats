/** Low-level source-owned installer. Returned objects are observed DATA only.
 * The private FreshTargetBirth composition, not a caller-supplied session or
 * digest, is the only issuer of an opaque installation fact. No grants here. */
import {createHash,randomUUID} from "node:crypto";
import {databaseTimestampMicros} from "../../packages/shared/src/database-clock.ts";

export interface SourceFile {readonly name:string;readonly sha256:string;readonly sql:string}
export interface SourceBundle {readonly files:readonly SourceFile[];readonly missing:readonly string[];readonly provenance:string}
export interface InstallerContext extends Record<string,unknown>{login:string;effective:string;database_name:string;database_oid:string;system_identifier:string;server_started_at:string;logical_time:string;birth:string|null;active_role:string;can_login:boolean}
export interface InstallerSession {query<T extends Record<string,unknown>>(sql:string,args?:readonly unknown[]):Promise<T[]>;context():Promise<InstallerContext>;release(discard?:boolean):Promise<void>}
export interface InstallerBirthData {readonly operationId:string;readonly databaseName:string;readonly databaseOid:string;readonly ownerRole:string;readonly systemIdentifier:string;readonly serverStartedAt:string;readonly nonce:string;readonly deadlineEpochMicros:string;readonly tenantId:string}
export interface MigrationReceipt {readonly name:string;readonly sha256:string;readonly status:"COMMIT-confirmed"|"already-recorded-skip";readonly backendId:string;readonly transactionId:string;readonly confirmedAt:string}
export interface InstallationData {readonly kind:"observed-fresh-source-installation-data";readonly executionId:string;readonly birth:InstallerBirthData;readonly files:readonly MigrationReceipt[];readonly history:readonly Record<string,unknown>[];readonly catalog:Readonly<Record<string,readonly Record<string,unknown>[]>>;readonly tables:readonly Readonly<{schema:string;name:string;kind:string;category:string;rowCount:string;rowDigest:string}>[];readonly fence:Readonly<{mechanism:string;observedSingleBackend:boolean;backendId:string}>;readonly sourceDigest:string;readonly observedAt:string;readonly sourceAccepted:false;readonly epochActivated:false;readonly access:"disabled";readonly sends:"disabled"}
export class SourceInstallationFailed extends Error {
 readonly primary:unknown;readonly secondary:readonly Readonly<{phase:string;error:unknown}>[];readonly receipts:readonly MigrationReceipt[];
 constructor(primary:unknown,secondary:readonly Readonly<{phase:string;error:unknown}>[],receipts:readonly MigrationReceipt[]){super("Fresh source installation failed or is uncertain; target remains held.",{cause:primary});this.name="SourceInstallationFailed";this.primary=primary;this.secondary=Object.freeze([...secondary]);this.receipts=Object.freeze([...receipts]);}
}
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
const DEC=/^[1-9][0-9]*$/,COUNT=/^(0|[1-9][0-9]*)$/;
const MUTEX="SELECT pg_advisory_lock(hashtextextended('seats-current-authority-v1',0))";
const UNLOCK="SELECT pg_advisory_unlock(hashtextextended('seats-current-authority-v1',0)) AS unlocked";
const TRANSACTION="SELECT pg_backend_pid()::text AS backend_id,pg_current_xact_id()::text AS transaction_id";
const OTHER_WRITERS="SELECT pid::text AS backend_id,backend_type FROM pg_stat_activity WHERE datid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND pid<>pg_backend_pid() ORDER BY pid";
const quote=(value:string)=>'"'+value.replaceAll('"','""')+'"';
function assert(value:unknown,message:string):asserts value{if(!value)throw Error(message);}
function bundleFiles(bundle:SourceBundle){
 assert(bundle.missing.length===0,"Exact current source bundle is incomplete: "+bundle.missing.join(","));
 // Copy primitive source fields before any asynchronous boundary. A caller's
 // later mutation must never replace SQL after its receipt pin was checked.
 const files=bundle.files.map(file=>Object.freeze({name:file.name,sha256:file.sha256,sql:file.sql})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0),seen=new Set<string>();
 for(const file of files){assert(/^\d{4}_[a-z0-9_]+\.sql$/.test(file.name),"Unnumbered source file");assert(!seen.has(file.name.slice(0,4)),"Ambiguous migration number");seen.add(file.name.slice(0,4));assert(/^[a-f0-9]{64}$/.test(file.sha256)&&hash(file.sql)===file.sha256,"Source byte pin mismatch");}
 assert(files.length>0,"No numbered source");return files;
}
function boundContext(r:InstallerContext,b:InstallerBirthData,last:bigint){
 const now=databaseTimestampMicros(r.logical_time);
 assert(r.login===b.ownerRole&&r.effective===b.ownerRole&&r.active_role==="none"&&r.can_login===true,"Original owner identity changed");
 assert(r.superuser===true||r.bypass===true,"Original privileged birth owner changed");
 assert(r.database_name===b.databaseName&&r.database_oid===b.databaseOid&&r.system_identifier===b.systemIdentifier&&r.server_started_at===b.serverStartedAt&&r.birth===b.nonce,"Original physical birth binding changed");
 assert(now!==null&&now>=last&&now<BigInt(b.deadlineEpochMicros),"Original physical target clock/deadline changed");
 return now;
}
async function target(c:InstallerSession,b:InstallerBirthData,last:bigint){
 const r=await c.context(),now=boundContext(r,b,last);
 assert((await c.query(OTHER_WRITERS)).length===0,"Another target backend defeats exclusive installer custody");
 assert((await c.query("SELECT gid FROM pg_prepared_xacts WHERE database=current_database() ORDER BY gid")).length===0,"Prepared transaction defeats exclusive installer custody");
 assert((await c.query("SELECT subname FROM pg_subscription WHERE subdbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND subenabled ORDER BY subname")).length===0,"Enabled subscription defeats exclusive installer custody");
 const validation=await c.query<{enabled:string}>("SELECT current_setting('check_function_bodies') AS enabled");assert(validation.length===1&&validation[0]?.enabled==="on","Function body validation must remain ON");
 return {context:r,clock:now};
}
async function transaction(c:InstallerSession){const rows=await c.query<{backend_id:string;transaction_id:string}>(TRANSACTION),r=rows[0];assert(rows.length===1&&r&&DEC.test(r.backend_id)&&DEC.test(r.transaction_id),"Actual backend/transaction identity missing");return r;}
const CATALOG=Object.freeze({
 database:`SELECT d.datname AS name,pg_get_userbyid(d.datdba) AS owner,d.datallowconn AS allow_connections,d.datistemplate AS template,d.datconnlimit AS connection_limit,d.datacl::text AS acl,d.encoding,d.datcollate,d.datctype,
 (SELECT COALESCE(jsonb_agg(jsonb_build_object('role',pg_get_userbyid(a.defaclrole),'schema',n.nspname,'object_type',a.defaclobjtype::text,'acl',a.defaclacl::text) ORDER BY pg_get_userbyid(a.defaclrole),n.nspname NULLS FIRST,a.defaclobjtype::text),'[]'::jsonb) FROM pg_default_acl a LEFT JOIN pg_namespace n ON n.oid=a.defaclnamespace) AS default_acls
 FROM pg_database d WHERE d.datname=current_database()`,
 nativeMetadataFunctions:"SELECT p.oid::regprocedure::text AS identity,pg_get_userbyid(p.proowner) AS owner,p.proacl::text AS acl,p.proconfig::text AS settings FROM pg_proc p WHERE p.oid='pg_catalog.pg_control_system()'::regprocedure ORDER BY p.oid",
 schemas:"SELECT n.oid::text AS oid,n.nspname AS name,pg_get_userbyid(n.nspowner) AS owner,n.nspacl::text AS acl FROM pg_namespace n WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)' ORDER BY n.nspname",
 relations:"SELECT n.nspname AS schema,c.relname AS name,c.relkind::text AS kind,pg_get_userbyid(c.relowner) AS owner,c.relrowsecurity AS rls,c.relforcerowsecurity AS forced_rls,c.relacl::text AS acl,CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid,true) END AS view_definition FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)' ORDER BY n.nspname,c.relname",
 columns:"SELECT n.nspname AS schema,c.relname AS relation,a.attnum,a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS not_null,a.attacl::text AS acl,pg_get_expr(d.adbin,d.adrelid) AS default_expression FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)' ORDER BY n.nspname,c.relname,a.attnum",
 functions:"SELECT n.nspname AS schema,p.oid::regprocedure::text AS identity,pg_get_userbyid(p.proowner) AS owner,p.prosecdef AS security_definer,p.proconfig::text AS settings,p.proacl::text AS acl,pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.prokind IN ('f','p') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)' ORDER BY n.nspname,p.oid::regprocedure::text",
 constraints:"SELECT n.nspname AS schema,c.conname AS name,c.contype::text AS kind,c.conrelid::regclass::text AS relation,pg_get_constraintdef(c.oid,true) AS definition,c.convalidated AS validated FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)' ORDER BY n.nspname,c.conname,c.oid",
 indexes:"SELECT schemaname AS schema,tablename AS relation,indexname AS name,indexdef AS definition FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog','information_schema') AND schemaname !~ '^pg_(toast|temp)' ORDER BY schemaname,tablename,indexname",
 triggers:`SELECT n.nspname::text AS schema,c.relname::text AS relation,t.tgname::text AS name,t.tgenabled::text AS enabled,pg_get_triggerdef(t.oid,true) AS definition
 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)'
 UNION ALL SELECT NULL::text,NULL::text,e.evtname::text,e.evtenabled::text,jsonb_build_object('event',e.evtevent,'owner',pg_get_userbyid(e.evtowner),'function',e.evtfoid::regprocedure::text,'tags',e.evttags)::text FROM pg_event_trigger e
 ORDER BY schema NULLS FIRST,relation NULLS FIRST,name`,
 policies:"SELECT schemaname AS schema,tablename AS relation,policyname AS name,permissive,roles::text,cmd,qual,with_check FROM pg_policies ORDER BY schemaname,tablename,policyname",
 roles:"SELECT rolname AS name,rolcanlogin AS login,rolsuper AS superuser,rolbypassrls AS bypass_rls,rolcreatedb AS create_db,rolcreaterole AS create_role,rolinherit AS inherit,rolreplication AS replication,rolconnlimit AS connection_limit,rolvaliduntil::text AS valid_until,pg_catalog.encode(public.digest(COALESCE(rolconfig::text,''),'sha256'),'hex') AS settings_digest FROM pg_roles WHERE rolname LIKE 'seats\\_%' ESCAPE '\\' ORDER BY rolname",
 memberships:"SELECT r.rolname AS role,m.rolname AS member,a.admin_option FROM pg_auth_members a JOIN pg_roles r ON r.oid=a.roleid JOIN pg_roles m ON m.oid=a.member WHERE r.rolname LIKE 'seats\\_%' ESCAPE '\\' OR m.rolname LIKE 'seats\\_%' ESCAPE '\\' ORDER BY r.rolname,m.rolname",
 types:"SELECT n.nspname AS schema,t.typname AS name,t.typtype::text AS kind,pg_get_userbyid(t.typowner) AS owner,t.typacl::text AS acl FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)' ORDER BY n.nspname,t.typname",
 enums:"SELECT n.nspname AS schema,t.typname AS type,e.enumlabel AS label,e.enumsortorder AS sort_order FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace ORDER BY n.nspname,t.typname,e.enumsortorder",
 sequences:"SELECT schemaname AS schema,sequencename AS name,sequenceowner AS owner,data_type,start_value,min_value,max_value,increment_by,cycle,cache_size,last_value FROM pg_sequences WHERE schemaname NOT IN ('pg_catalog','information_schema') AND schemaname !~ '^pg_(toast|temp)' ORDER BY schemaname,sequencename",
 extensions:"SELECT e.extname AS name,e.extversion AS version,n.nspname AS schema,pg_get_userbyid(e.extowner) AS owner FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace ORDER BY e.extname",

 // Protection compares these observations as DATA. They do not attest source,
 // operator authority, backup/restore, or a protected epoch. Never return raw
 // role settings or large-object payloads to client-side reports.
 databaseRoleSettings:"SELECT CASE WHEN s.setdatabase=0 THEN NULL ELSE d.datname END AS database,CASE WHEN s.setrole=0 THEN NULL ELSE r.rolname END AS role,pg_catalog.encode(public.digest(COALESCE(s.setconfig::text,''),'sha256'),'hex') AS settings_digest FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid=s.setdatabase LEFT JOIN pg_roles r ON r.oid=s.setrole WHERE s.setdatabase=0 OR d.datname=current_database() ORDER BY database NULLS FIRST,role NULLS FIRST",
 largeObjects:"SELECT m.oid::text AS oid,pg_get_userbyid(m.lomowner) AS owner,m.lomacl::text AS acl,(SELECT count(*)::text FROM pg_largeobject p WHERE p.loid=m.oid) AS page_count,(SELECT COALESCE(sum(octet_length(p.data)),0)::text FROM pg_largeobject p WHERE p.loid=m.oid) AS byte_count,pg_catalog.encode(public.digest(COALESCE((SELECT jsonb_agg(jsonb_build_object('page',p.pageno,'sha256',pg_catalog.encode(public.digest(p.data,'sha256'),'hex')) ORDER BY p.pageno) FROM pg_largeobject p WHERE p.loid=m.oid),'[]'::jsonb)::text,'sha256'),'hex') AS page_manifest_digest FROM pg_largeobject_metadata m ORDER BY m.oid",
 tablespaces:"SELECT t.spcname AS name,pg_get_userbyid(t.spcowner) AS owner,t.spcacl::text AS acl,pg_tablespace_location(t.oid) AS location,pg_catalog.encode(public.digest(COALESCE(t.spcoptions::text,''),'sha256'),'hex') AS options_digest FROM pg_tablespace t ORDER BY t.spcname",
 writerAndPreparedState:"SELECT 'backend'::text AS kind,a.pid::text AS identity,a.usename::text AS owner,a.backend_type::text AS state FROM pg_stat_activity a WHERE a.datid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND a.pid<>pg_backend_pid() UNION ALL SELECT 'prepared',p.gid,p.owner::text,p.database::text FROM pg_prepared_xacts p WHERE p.database=current_database() UNION ALL SELECT 'subscription',s.subname,pg_get_userbyid(s.subowner),'enabled' FROM pg_subscription s WHERE s.subdbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND s.subenabled ORDER BY kind,identity,owner,state",

});
function category(schema:string,name:string){return schema==="pgboss"?"queue":/history|tombstone|privacy|retention/.test(name)?"history":/attempt|lease|inbox|outbox|intent|delivery|provider_event|command/.test(name)?"attempt-or-pending":name==="schema_migrations"?"migration-history":"domain";}
export async function observeInstalledCatalog(c:Pick<InstallerSession,"query">){
 const catalog:Record<string,readonly Record<string,unknown>[]>={};for(const [name,sql] of Object.entries(CATALOG))catalog[name]=Object.freeze(await c.query(sql));
 for(const name of ["schema_migrations","tenant","choice_journal_epoch","choice_journal_command"])
  assert(catalog.relations?.some(r=>r.schema==="public"&&r.name===name&&["r","p"].includes(String(r.kind))),"Required installed core relation absent from observed catalogue: "+name);
 const tables:{schema:string;name:string;kind:string;category:string;rowCount:string;rowDigest:string}[]=[];
 for(const relation of catalog.relations??[]){if(!["r","p","m","f"].includes(String(relation.kind)))continue;assert(relation.kind!=="f","Foreign table defeats closed census");const schema=String(relation.schema),name=String(relation.name);assert(schema.length>0&&name.length>0,"Invalid observed relation identifier");
  // Only digests leave PostgreSQL. Real operator session/token rows must never
  // be fetched into a report or hashed from raw client-side credential data.
  const rows=await c.query<{row_count:string;row_digest:string}>(`SELECT count(*)::text AS row_count,pg_catalog.encode(public.digest(COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb)::text,'sha256'),'hex') AS row_digest FROM ${quote(schema)}.${quote(name)} t`),row=rows[0];assert(rows.length===1&&row&&COUNT.test(row.row_count)&&/^[a-f0-9]{64}$/.test(row.row_digest),"Full table census UNKNOWN");
  tables.push(Object.freeze({schema,name,kind:String(relation.kind),category:category(schema,name),rowCount:row.row_count,rowDigest:row.row_digest}));
 }
 return Object.freeze({catalog:Object.freeze(catalog),tables:Object.freeze(tables)});
}
/** Comparison of observed DATA only. The private birth module chooses its own
 * stored original baseline; this utility cannot issue any installation seal. */
export function assertOriginalInstallerBaseline(observed:Awaited<ReturnType<typeof observeInstalledCatalog>>,baseline:Pick<InstallationData,"catalog"|"tables">,phase:"before-held"|"held"){
 assert(JSON.stringify(observed.catalog)===JSON.stringify(baseline.catalog),"Installed catalogue differs from original actual installer baseline");
 assert(observed.tables.length===baseline.tables.length,"Installed table coverage differs");
 for(let i=0;i<baseline.tables.length;i++){const before=baseline.tables[i]!,now=observed.tables[i]!;
  assert(before.schema===now.schema&&before.name===now.name&&before.kind===now.kind&&before.category===now.category,"Installed table identity differs");
  if(phase==="held"&&now.schema==="public"&&now.name==="choice_journal_epoch"){assert(before.rowCount==="0"&&now.rowCount==="1","HELD epoch row count differs");continue;}
  assert(now.rowCount===before.rowCount&&now.rowDigest===before.rowDigest,"Installed row/history/queue/attempt baseline differs: "+now.schema+"."+now.name);
 }
}

/** Preserves migrate.ts .sql lexical/numeric order, existing-version skip and
 * per-file BEGIN/raw SQL/version INSERT/COMMIT. No password/queue installer is
 * invented here. Queue state is observed, never silently installed by a stub. */
export async function runSourceInstallation(c:InstallerSession,b:InstallerBirthData,bundle:SourceBundle):Promise<InstallationData>{
 // Every ordinary SQL submission rechecks original native target time/identity.
 // Only rollback and release of this session's own mutex bypass ordinary time;
 // the separately granted outer native composition owns the cleanup reserve.
 const original=c;let nativeClock=0n;
 c={async query<T extends Record<string,unknown>>(sql:string,args:readonly unknown[]=[]){if(sql!=="ROLLBACK"&&sql!==UNLOCK)nativeClock=boundContext(await original.context(),b,nativeClock);return original.query<T>(sql,args);},async context(){const observed=await original.context();nativeClock=boundContext(observed,b,nativeClock);return observed;},release:discard=>original.release(discard)};
 const receipts:MigrationReceipt[]=[],secondary:{phase:string;error:unknown}[]=[];let primary:unknown=null,locked=false,inTransaction=false,discard=false,last=0n,data:InstallationData|null=null;
 try{
  const files=bundleFiles(bundle),executionId=randomUUID();await c.query(MUTEX);locked=true;
  let checked=await target(c,b,last);last=checked.clock;
  const initial=await c.query("SELECT c.oid::text AS oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' UNION ALL SELECT p.oid::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' UNION ALL SELECT t.oid::text FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' UNION ALL SELECT e.oid::text FROM pg_extension e WHERE e.extname<>'plpgsql' UNION ALL SELECT e.oid::text FROM pg_event_trigger e UNION ALL SELECT n.oid::text FROM pg_namespace n WHERE n.nspname NOT IN ('public','pg_catalog','information_schema','pg_toast') AND n.nspname !~ '^pg_(temp|toast_temp)_[0-9]+$'");assert(initial.length===0,"Fresh birth already has schema objects; no prior-schema adoption");
  assert((await c.query("SELECT rolname FROM pg_roles WHERE rolname LIKE 'seats\\_%' ESCAPE '\\' AND rolname<>$1 ORDER BY rolname",[b.ownerRole])).length===0,"Prior Seats roles require a separate supported baseline/isolated cluster grant");
  for(const file of files){
   checked=await target(c,b,last);last=checked.clock;const version=file.name.slice(0,-4),reg=await c.query<{reg:string|null}>("SELECT to_regclass('public.schema_migrations') AS reg");
   assert(reg.length===1,"Migration ledger existence UNKNOWN");
   if(reg[0]?.reg){const seen=await c.query("SELECT 1 FROM schema_migrations WHERE version = $1",[version]);if(seen.length){receipts.push(Object.freeze({name:file.name,sha256:file.sha256,status:"already-recorded-skip",backendId:"",transactionId:"",confirmedAt:checked.context.logical_time}));continue;}}
   await c.query("BEGIN");inTransaction=true;
   const before=await transaction(c);await c.query(file.sql);
   checked=await target(c,b,last);last=checked.clock;const after=await transaction(c);assert(after.backend_id===before.backend_id&&after.transaction_id===before.transaction_id,"Migration escaped original transaction");
   await c.query("INSERT INTO schema_migrations (version) VALUES ($1)",[version]);
   await c.query("COMMIT");inTransaction=false;
   checked=await target(c,b,last);last=checked.clock;
   receipts.push(Object.freeze({name:file.name,sha256:file.sha256,status:"COMMIT-confirmed",backendId:before.backend_id,transactionId:before.transaction_id,confirmedAt:checked.context.logical_time}));
  }
  assert(receipts.every(r=>r.status==="COMMIT-confirmed"),"A fresh-only installation cannot adopt already-recorded source bytes");
  // Seed only the newly generated private birth tenant; no people, contacts,
  // policies, queue attempts, operator rows or accepted history are fabricated.
  await c.query("BEGIN");inTransaction=true;const seed=await transaction(c);
  assert((await c.query("SELECT tenant_id::text AS tenant_id FROM public.tenant ORDER BY tenant_id")).length===0,"Fresh tenant seed is not pristine");
  await c.query("INSERT INTO public.tenant(tenant_id,name,timezone) VALUES($1,'Synthetic fresh recovery target','UTC')",[b.tenantId]);
  const seedEnd=await transaction(c);assert(seedEnd.backend_id===seed.backend_id&&seedEnd.transaction_id===seed.transaction_id,"Seed escaped transaction");await c.query("COMMIT");inTransaction=false;
  await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");inTransaction=true;
  checked=await target(c,b,last);last=checked.clock;const censusIdentity=await transaction(c);
  const history=await c.query("SELECT version,applied_at::text AS applied_at FROM public.schema_migrations ORDER BY version");
  assert(JSON.stringify(history.map(r=>r.version))===JSON.stringify(files.map(f=>f.name.slice(0,-4))),"Observed source history differs from exact installed tuple");
  const {catalog,tables}=await observeInstalledCatalog(c);
  checked=await target(c,b,last);last=checked.clock;const finalTx=await transaction(c);assert(finalTx.backend_id===censusIdentity.backend_id&&finalTx.transaction_id===censusIdentity.transaction_id,"Census escaped original snapshot");
  await c.query("COMMIT");inTransaction=false;
  const final=await target(c,b,last);last=final.clock;
  data=Object.freeze({kind:"observed-fresh-source-installation-data",executionId,birth:Object.freeze({...b}),files:Object.freeze(receipts),history:Object.freeze(history),catalog:Object.freeze(catalog),tables:Object.freeze(tables),fence:Object.freeze({mechanism:"seats-current-authority-v1 session advisory mutex plus observed single target backend",observedSingleBackend:true,backendId:censusIdentity.backend_id}),sourceDigest:hash(JSON.stringify(files.map(({name,sha256})=>({name,sha256})))),observedAt:final.context.logical_time,sourceAccepted:false,epochActivated:false,access:"disabled",sends:"disabled"});
 }catch(error){primary=error;discard=true;}
 finally{
  if(inTransaction)try{await c.query("ROLLBACK");}catch(error){secondary.push({phase:"rollback",error});discard=true;primary??=error;}
  if(locked)try{const rows=await c.query<{unlocked:boolean}>(UNLOCK);assert(rows.length===1&&rows[0]?.unlocked===true,"Exclusive writer unlock UNKNOWN");}catch(error){secondary.push({phase:"writer-unlock",error});discard=true;primary??=error;}
  try{await c.release(discard);}catch(error){secondary.push({phase:"native-release",error});primary??=error;}
 }
 if(primary!==null)throw new SourceInstallationFailed(primary,secondary,receipts);
 assert(data!==null,"Installation ended without observed DATA");return data;
}
