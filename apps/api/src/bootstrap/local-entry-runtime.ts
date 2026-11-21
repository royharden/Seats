/** Explicit local EXTERNAL mock only; internal authentication remains canonical. */
import { createHmac } from "node:crypto";
import type { Clock, RuntimeConfig } from "@seats/shared";
import type { Pool } from "pg";
import type { AuthContext } from "../platform/session.ts";
import { createLocalMockEntryProvider, LOCAL_SINK_HOSTS, type MockSinkReply } from "../platform/local-mock-entry-provider.ts";
import { createAccountEntryRateGate } from "../platform/account-entry-rate-gate.ts";
import { ENTRY_RATE_ROUTES, type EntryRateRoute, type EntryRouteBudgets } from "../platform/account-entry-rate-limit.ts";
import type { AccountEntryService, AccountEntryRateGate } from "../routes/auth/account-entry.ts";
import type { AuthOptions } from "./auth.ts";
import { composeAccountEntry } from "./account-entry-service.ts";
import { createSessionServices } from "./session-services.ts";

export interface LocalEntryPolicy {
  readonly mode: "local-mock";
  readonly sinkURL: string;
  readonly syntheticPhones: readonly string[];
  readonly capacity: number;
  readonly timeoutMs: number;
  readonly maxAckBytes: number;
  readonly expiresInMs: number;
  readonly maxAttempts: number;
  readonly claimTtlMs: number;
  readonly budgets: Readonly<Record<EntryRateRoute, EntryRouteBudgets>>;
}
export interface LocalEntryMount {
  readonly service: AccountEntryService;
  /** Called only after buildServer creates its canonical AuthContext. */
  readonly bindRateGate: (auth: AuthContext) => AccountEntryRateGate;
}
const unavailable = () => new Error("Local account entry configuration unavailable.");
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw unavailable();
  return value as Record<string, unknown>;
}
function keys(record: Record<string, unknown>, expected: readonly string[]) {
  if (Object.keys(record).length !== expected.length || expected.some(k => !Object.hasOwn(record,k))) throw unavailable();
}
function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 2147483647) throw unavailable();
  return value;
}
function sink(value: unknown): string {
  if (typeof value !== "string") throw unavailable();
  let url: URL;
  try { url = new URL(value); } catch { throw unavailable(); }
  if (!["http:","https:"].includes(url.protocol) || !LOCAL_SINK_HOSTS.includes(url.hostname)
    || url.pathname !== "/messages" || url.username || url.password || url.search || url.hash) throw unavailable();
  return url.href;
}
/** Policy is explicit nonsecret JSON, selected by ROOT; no TTL/rate/transport defaults. */
export function parseLocalEntryPolicy(json: string): Readonly<LocalEntryPolicy> {
  try {
    const p=object(JSON.parse(json));
    keys(p,["mode","sinkURL","syntheticPhones","capacity","timeoutMs","maxAckBytes","expiresInMs","maxAttempts","claimTtlMs","budgets"]);
    if (p.mode!=="local-mock" || !Array.isArray(p.syntheticPhones) || p.syntheticPhones.length===0
      || p.syntheticPhones.some(v=>typeof v!=="string" || !/^\+1[2-9][0-9]{2}55501[0-9]{2}$/.test(v))
      || new Set(p.syntheticPhones).size!==p.syntheticPhones.length) throw unavailable();
    const raw=object(p.budgets);keys(raw,ENTRY_RATE_ROUTES);
    const routes=ENTRY_RATE_ROUTES.map(route=>{
      const r=object(raw[route]);keys(r,["contact","origin","principal"]);
      const budget=(name:string)=>{const b=object(r[name]);keys(b,["maximum","windowMs"]);return Object.freeze({maximum:integer(b.maximum),windowMs:integer(b.windowMs)});};
      return [route,Object.freeze({contact:budget("contact"),origin:budget("origin"),principal:budget("principal")})] as const;
    });
    const budgets=Object.freeze(Object.fromEntries(routes)) as Readonly<Record<EntryRateRoute,EntryRouteBudgets>>;
    return Object.freeze({mode:"local-mock",sinkURL:sink(p.sinkURL),syntheticPhones:Object.freeze([...p.syntheticPhones] as string[]),
      capacity:integer(p.capacity),timeoutMs:integer(p.timeoutMs),maxAckBytes:integer(p.maxAckBytes),
      expiresInMs:integer(p.expiresInMs),maxAttempts:integer(p.maxAttempts),claimTtlMs:integer(p.claimTtlMs),budgets});
  } catch { throw unavailable(); }
}

/** Required fetch port; main supplies actual fetch. Tests inject EXTERNAL transport only.
 * A single deadline covers headers AND the bounded response body; no redirects/retries. */
export function createBoundedMockTransport(fetcher: typeof fetch, policy: Pick<LocalEntryPolicy,"timeoutMs"|"maxAckBytes">) {
  const timeoutMs=integer(policy.timeoutMs), maxAckBytes=integer(policy.maxAckBytes), selectedFetch=fetcher;
  if (typeof selectedFetch!=="function") throw unavailable();
  return async (target: string, init: Readonly<RequestInit>): Promise<MockSinkReply> => {
    const url=sink(target), controller=new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const discard=()=>{try{void reader?.cancel().catch(()=>{});}catch{/* no provider error escapes */}};
    try {
      const deadline=new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>{controller.abort();discard();reject(new Error("Local mock delivery unavailable."));},timeoutMs);});
      const delivery=(async()=>{
        const response=await selectedFetch(url,{...init,redirect:"error",credentials:"omit",cache:"no-store",referrerPolicy:"no-referrer",signal:controller.signal});
        if (controller.signal.aborted) {try{void response.body?.cancel().catch(()=>{});}catch{}throw new Error();}
        if(response.redirected || response.url!==url) {try{void response.body?.cancel().catch(()=>{});}catch{}throw new Error();}
        const status=response.status;
        if(status!==201){try{void response.body?.cancel().catch(()=>{});}catch{}return Object.freeze({status,redirected:false,url,json:async()=>null});}
        const length=response.headers.get("content-length");
        if(length!==null && (!/^\d+$/.test(length) || Number(length)>maxAckBytes)) {try{void response.body?.cancel().catch(()=>{});}catch{}throw new Error();}
        if(!response.body)throw new Error();
        reader=response.body.getReader();const chunks:Uint8Array[]=[];let size=0;
        for(;;){const next=await reader.read();if(next.done)break;size+=next.value.byteLength;if(size>maxAckBytes){discard();throw new Error();}chunks.push(next.value);}
        const bytes=Buffer.concat(chunks,size);const parsed:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
        return Object.freeze({status,redirected:false,url,json:async()=>parsed});
      })();
      return await Promise.race([delivery,deadline]);
    } catch {throw new Error("Local mock delivery unavailable.");}
    finally {if(timer!==undefined)clearTimeout(timer);controller.abort();discard();}
  };
}

export function deriveEntryRateSecret(secret: string): Uint8Array {
  if(typeof secret!=="string" || secret.length<32)throw unavailable();
  return createHmac("sha256",secret).update("seats:local-entry:rate-key:v1").digest();
}
export function createLocalEntryRuntime(input: {
  pool: Pool; clock: Clock; config: Pick<RuntimeConfig,"environment"|"authSecret"|"publicBaseUrl">;
  policyJSON: string; fetch: typeof fetch;
}) {
  const {pool,clock}=input, now=clock.now.bind(clock), secret=input.config.authSecret, publicOrigin=input.config.publicBaseUrl;
  const environment=input.config.environment==="local"?"development":input.config.environment==="test"?"test":null;
  if(!environment || !pool || typeof pool.connect!=="function")throw unavailable();
  const policy=parseLocalEntryPolicy(input.policyJSON), rateSecret=deriveEntryRateSecret(secret);
  const origin=new URL(publicOrigin);
  const secureCookies=origin.protocol==="https:";
  if(!["http:","https:"].includes(origin.protocol) || origin.origin!==publicOrigin)throw unavailable();
  const transport=createBoundedMockTransport(input.fetch,policy);
  const provider=createLocalMockEntryProvider({environment,sinkURL:policy.sinkURL,syntheticPhones:policy.syntheticPhones,capacity:policy.capacity,now,transport});
  // Raw SDK paths are all denied. No legacy SDK-issued code may use an alternate sender.
  const otp=Object.freeze({async sendOtp(_phone:string,_code:string):Promise<void>{throw new Error("Legacy OTP delivery unavailable.");}});
  const options:AuthOptions=Object.freeze({pool,secret,publicOrigin,secureCookies,otp});
  const sessions=createSessionServices(options);
  const service=composeAccountEntry(options,provider,Object.freeze({now,expiresInMs:policy.expiresInMs,maxAttempts:policy.maxAttempts,claimTtlMs:policy.claimTtlMs}));
  const entry:LocalEntryMount=Object.freeze({service,bindRateGate:(auth:AuthContext)=>createAccountEntryRateGate({pool,auth,secret:rateSecret,budgets:policy.budgets})});
  return Object.freeze({...sessions,entry});
}
