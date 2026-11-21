/** SOURCE PROPOSAL: internal SDK reads only; never an HTTP SDK handler.
 * Supported SDK deferral suppresses GET refresh AND expired-row deletion.
 * ALL SDK response headers/cookies/bodies stay internal and are discarded.
 * No sliding renewal route is supplied by this proposal.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { BetterAuthOptions } from "better-auth";
import type { Pool, PoolClient } from "pg";
import type { Tx } from "@seats/db";
import { types } from "node:util";
import { identitySchema } from "./identity-schema.ts";
import type { createAuth, InternalSessionFactoryOptions } from "../bootstrap/auth.ts";

export interface CanonicalSessionIdentity { userId: string; sessionId: string }
export interface CanonicalSessionResolver {
  resolve(headers: Headers): Promise<Readonly<CanonicalSessionIdentity> | null>;
  /** Mandatory first step in a caller transaction, before its protected reads/effects. */
  current(tx: Tx, identity: Readonly<CanonicalSessionIdentity>): Promise<Readonly<CanonicalSessionIdentity> | null>;
}
export class SessionUnavailable extends Error {
  readonly statusCode = 503;
  constructor() { super("Session storage unavailable."); this.name = "SessionUnavailable"; }
}
const APPLY = Reflect.apply;
const DESCRIPTOR = Object.getOwnPropertyDescriptor;
const IS_PROXY = types.isProxy;
interface SessionQuery {
  readonly tx: Tx;
  readonly query: Tx["query"];
  readonly writable: boolean;
  readonly enumerable: boolean;
  readonly configurable: boolean;
}
// Capture before the first await. No getter, proxy trap or function-owned
// call/apply/bind can substitute the session row or its post-wait database clock.
function captureQuery(tx: Tx): SessionQuery {
  if (!tx || IS_PROXY(tx)) throw new SessionUnavailable();
  const descriptor = DESCRIPTOR(tx, "query");
  if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "function"
    || IS_PROXY(descriptor.value)) throw new SessionUnavailable();
  return { tx, query: descriptor.value as Tx["query"], writable: descriptor.writable === true,
    enumerable: descriptor.enumerable === true, configurable: descriptor.configurable === true };
}
function assertQuery(binding: SessionQuery): void {
  const descriptor = DESCRIPTOR(binding.tx, "query");
  if (!descriptor || !("value" in descriptor) || descriptor.value !== binding.query
    || descriptor.writable !== binding.writable || descriptor.enumerable !== binding.enumerable
    || descriptor.configurable !== binding.configurable) throw new SessionUnavailable();
}
async function read<T extends Record<string, unknown>>(binding: SessionQuery, sql: string, params?: readonly unknown[]): Promise<T[]> {
  assertQuery(binding);
  const rows = await APPLY(binding.query, binding.tx, [sql, params]) as T[];
  assertQuery(binding);
  return rows;
}
const uuid = (v: unknown): v is string => typeof v === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const stamp = (v: unknown): number => {
  if (typeof v !== "string" || !Number.isFinite(Date.parse(v))) throw new SessionUnavailable();
  return Date.parse(v);
};
function rowTx(client: PoolClient): Tx {
  return { async query<T extends Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<T[]> {
    const result = await client.query(text, params ? [...params] : undefined);
    return result.rows as T[];
  } };
}
/** The same global key as current-purpose/entry writers; helper grants no identity.
 * READ COMMITTED is required: an earlier RR snapshot cannot prove post-wait revocation.
 * Unsupported caller isolation fails closed, rather than changing it inside a live Tx.
 */
async function fence(binding: SessionQuery): Promise<void> {
  const role = await read<{ actor: string; login: string; isolation: string }>(binding,
    "SELECT current_user AS actor, session_user AS login, current_setting('transaction_isolation') AS isolation");
  if (role.length !== 1 || role[0]?.actor !== "seats_app" || role[0]?.login !== "seats_app"
    || role[0]?.isolation !== "read committed") throw new SessionUnavailable();
  const locked = await read<{ locked: boolean }>(binding, "SELECT public.seats_lock_entry_challenges() AS locked");
  if (locked.length !== 1 || locked[0]?.locked !== true) throw new SessionUnavailable();
}
async function stored(binding: SessionQuery, identity: Readonly<CanonicalSessionIdentity>, token?: string): Promise<Readonly<CanonicalSessionIdentity> | null> {
  if (!uuid(identity.userId) || !uuid(identity.sessionId)) throw new SessionUnavailable();
  const userId=identity.userId.toLowerCase(), sessionId=identity.sessionId.toLowerCase();
  const rows = await read<{ id: string; user_id: string; expires_at: string }>(binding,
    `/* session:current */ SELECT s.id::text,s.user_id::text,s.expires_at::text
      FROM identity_session s JOIN identity_user u ON u.id=s.user_id
      WHERE s.id=$1::uuid AND s.user_id=$2::uuid AND u.phone_number_verified=true
      AND ($3::text IS NULL OR s.token=$3::text)`, [sessionId,userId,token ?? null]);
  // A distinct DB clock read follows the row query, after canonical lock waits.
  const clocks = await read<{ at: string }>(binding, "SELECT clock_timestamp()::text AS at");
  if (clocks.length !== 1) throw new SessionUnavailable();
  const now=stamp(clocks[0]?.at);
  if (rows.length === 0) return null; // confirmed absent/revoked/unverified identity
  if (rows.length !== 1 || rows[0]?.id !== sessionId || rows[0]?.user_id !== userId) throw new SessionUnavailable();
  if (now >= stamp(rows[0].expires_at)) return null; // confirmed expired; no SDK delete
  return Object.freeze({ userId,sessionId });
}
export function createCanonicalSessionResolver(ports: {
  pool: Pool;
  /** Closure over canonical createAuth options, never a copied/default configuration. */
  makeAuth(input: InternalSessionFactoryOptions): ReturnType<typeof createAuth>;
}): CanonicalSessionResolver {
  if (!ports.pool || typeof ports.makeAuth !== "function") throw new SessionUnavailable();
  // Private credential provenance: public IDs/serialized DTOs cannot replace the
  // SDK-authenticated token. Rechecks reject token rotation under unchanged IDs.
  const credentials=new WeakMap<object,string>();
  return {
    async resolve(inputHeaders) {
      const headers=new Headers(inputHeaders);headers.delete("authorization");
      let client: PoolClient | undefined, committed=false, released=false;
      let value: {identity:Readonly<CanonicalSessionIdentity>;token:string} | null = null;
      try {
        client=await ports.pool.connect();
        const owned=client;
        const database=drizzle(owned,{ schema:identitySchema, logger:false });
        value=await database.transaction(async sdkTx => {
          const tx=rowTx(owned);
          const binding=captureQuery(tx);
          await fence(binding); // before factory context or any SDK identity/session query
          const auth=ports.makeAuth({kind:"session-read",database:drizzleAdapter(sdkTx,{provider:"pg",schema:identitySchema,transaction:true})});
          const sdkOptions: BetterAuthOptions = auth.options;
          if (sdkOptions.session?.deferSessionRefresh !== true || sdkOptions.session.cookieCache?.enabled !== false
            || sdkOptions.secondaryStorage) throw new SessionUnavailable();
          const response=await auth.api.getSession({headers,method:"GET",query:{disableCookieCache:true,disableRefresh:true},asResponse:true});
          if (!response.ok) throw new SessionUnavailable();
          const result: unknown=await response.json();
          // SDK errors throw or return non-2xx; they are NEVER mapped to anonymous.
          if (result === null) return null; // SDK confirmed no authentic live credential
          if (!result || typeof result !== "object") throw new SessionUnavailable();
          const body=result as {session?:{id?:unknown;userId?:unknown;token?:unknown};user?:{id?:unknown}};
          if (!uuid(body.session?.id) || !uuid(body.user?.id) || body.session.userId!==body.user.id
            || typeof body.session.token!=="string" || !body.session.token) throw new SessionUnavailable();
          const identity=await stored(binding,{userId:body.user.id,sessionId:body.session.id},body.session.token);
          return identity ? {identity,token:body.session.token} : null;
          // response and ALL library headers/cookies/body/token are discarded here.
        });
        committed=true;
      } catch {
        // Includes acquisition, BEGIN, helper, SDK, storage, COMMIT and ROLLBACK.
        // Successful ROLLBACK after a lost COMMIT does not restore certainty.
      } finally {
        if (client) {
          try { client.release(committed ? undefined : new Error("Discard unavailable session client")); released=true; }
          catch { /* exactly one release attempt; never return identity after failed teardown */ }
        }
      }
      if (!committed || !released) throw new SessionUnavailable();
      if (!value) return null;
      credentials.set(value.identity,value.token);
      return value.identity; // only after confirmed COMMIT and successful release
    },
    async current(tx, identity) {
      const token=credentials.get(identity);
      if (!token) throw new SessionUnavailable();
      const original=Object.freeze({...identity});
      try { const binding=captureQuery(tx); await fence(binding); return await stored(binding,original,token) ? identity : null; }
      catch { throw new SessionUnavailable(); }
    },
  };
}
