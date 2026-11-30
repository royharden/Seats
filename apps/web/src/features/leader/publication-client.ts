import type { CurrentPublicationView } from "../../../../../packages/domain/dispatch/src/current-publication.ts";
import type { Revisions } from "../../../../../packages/domain/dispatch/src/sunday-publication.ts";
import { currentSession, sessionGeneration, signOut } from "../../shell/session.ts";
export interface PreparedPublication { proposalId: string; expected: Revisions; mode: "weekly_automatic" | "leader_event"; coveredLegs: number; unmetLegs: number }
export interface LeaderCurrent { publication: CurrentPublicationView; tenantVersion: string }
export interface LeaderResponse { status: number; body: unknown }
export interface LeaderPublicationClient {
  current(signal?: AbortSignal): Promise<LeaderResponse>;
  prepare(tenantVersion: string, signal?: AbortSignal): Promise<LeaderResponse>;
  publish(prepared: PreparedPublication, commandId: string, signal?: AbortSignal): Promise<LeaderResponse>;
}
/** Same-origin HTTP only. No persistent private state, automatic retry or guessed authority. */
export function createLeaderPublicationClient(tenantId: string, occurrenceId: string,
  fetcher: typeof fetch = fetch, mode: PreparedPublication["mode"] = "weekly_automatic"): LeaderPublicationClient {
  const path = `/v1/dispatch/occurrences/${encodeURIComponent(occurrenceId)}`;
  const headers = { accept: "application/json", "x-seats-ward": tenantId };
  const stale = ():LeaderResponse=>({status:0,body:{family:"stale_session"}});
  const allowed = (generation:number)=>{const session=currentSession();return generation===sessionGeneration()&&session.signedIn&&session.tenantId===tenantId;};
  const read = async (response: Response,generation:number): Promise<LeaderResponse> => {
    const body:unknown=await response.json().catch(()=>null);
    if(!allowed(generation))return stale();
    if(response.status===401)signOut();
    return {status:response.status,body};
  };
  async function post(action: string, version: string, payload: object, commandId: string, signal?: AbortSignal) {
    const generation=sessionGeneration();if(!allowed(generation))return stale();
    const captured=structuredClone(payload);
    const response = await fetcher("/v1/auth/csrf", { credentials: "same-origin", cache: "no-store", headers, signal });
    const body: unknown = await response.json().catch(() => null);
    if(!allowed(generation))return stale();
    if (!response.ok || !body || typeof body !== "object" || !("csrfToken" in body) || typeof body.csrfToken !== "string" || !body.csrfToken) return { status: 403, body: { family: "forbidden" } };
    signal?.throwIfAborted();
    return read(await fetcher(`${path}/${action}`, { method: "POST", credentials: "same-origin", cache: "no-store", signal,
      headers: { ...headers, "content-type": "application/json", "x-seats-csrf": body.csrfToken },
      body: JSON.stringify({ command_id: commandId, expected_version: Number(version), tenant_context: tenantId, payload:captured }) }),generation);
  }
  return {
    current: async signal => {const generation=sessionGeneration();return allowed(generation)?read(await fetcher(path, { credentials: "same-origin", cache: "no-store", headers, signal }),generation):stale();},
    prepare: (version, signal) => post("prepare", version, { mode }, crypto.randomUUID(), signal),
    publish: (prepared, commandId, signal) => post("publish", prepared.expected.tenant,
      { mode: prepared.mode, proposalId: prepared.proposalId, expected: { ...prepared.expected } }, commandId, signal),
  };
}
