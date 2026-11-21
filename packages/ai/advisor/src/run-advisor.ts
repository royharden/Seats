/** Selective recovery of saved d05 request/pseudonym/timeout orchestration.
 * No SDK, model implementation, network, logging or publication is provided here.
 * The caller supplies an immutable validated solve, genuine clock/meeting context,
 * current authority and an explicitly configured port. Synthetic tests qualify none
 * of those production bindings or the configured model's actual identity.
 */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { OBJECTIVE_KEYS, type MatchInput, type MatchResult } from "../../../matching/src/index.ts";
import { gateProposal, type AdvisorOutcome, type GateContext, type RuleClass } from "./index.ts";

export const ADVISOR_DEFAULT_TIMEOUT_MS = 8_000;
export interface AdvisorPayload {
  run_ref: string;
  venue: string;
  parties: { party: string; stop: string | null; direction: "outbound" | "return"; size: number; required: boolean; flagged: boolean; needs_restraint: number }[];
  drivers: { driver: string; origin: string | null; bucket: string; direction: "outbound" | "return"; rider_seats: number | null; tier: string }[];
  minutes: { from: string; to: string; bucket: string; minutes: number; quality: string }[];
  plan: { driver: string; parties: string[] }[];
  objective: { keys: readonly string[]; value: number[] };
}
export interface AdvisorRequest {
  payload: AdvisorPayload;
  fieldNames: string[];
  digest: string;
  modelId: string;
}
export interface AdvisorPort {
  /** Configured identity only; this module does not verify a real model/provider. */
  readonly modelId: string;
  /** Must return promptly and perform asynchronous, abort-aware work. AbortSignal
   * cannot preempt arbitrary synchronous JS; an overdue value is rejected once
   * control returns, but this adapter cannot guarantee prompt return for a blocking port.
   */
  propose(request: Readonly<AdvisorRequest>, options: { signal: AbortSignal }): Promise<string>;
}
export interface Pseudonyms { party: Map<string, string>; driver: Map<string, string>; stop: Map<string, string> }
type RunnerRule = RuleClass | "disabled" | "outside_window" | "invalid_configuration";
export type RunnerAdvice = AdvisorOutcome | {
  published: false;
  record: { rule_class: RunnerRule; run_ref: string; tenant: string; at: string };
};
export interface AdvisorRun { baseline: MatchResult; advice: RunnerAdvice }
export interface AdvisorRunContext extends GateContext {
  meetingAt: string;
  modelId: string;
  authority: "disabled" | "advise_only";
  /** May reduce the default deadline, never extend it beyond eight seconds. */
  timeoutMs?: number;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
}
function fieldNames(value: unknown, prefix = ""): string[] {
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((entry) => fieldNames(entry, `${prefix}[]`));
  return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => {
    const name = prefix ? `${prefix}.${key}` : key;
    return [name, ...fieldNames(entry, name)];
  });
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Explicit projections only: no occupant facts, raw IDs, places or block data escape.
 * Stop and hour aliases preserve the meaning of the matrix without exposing geography.
 */
export function buildAdvisorRequest(input: MatchInput, base: MatchResult, runRef: string, modelId: string): { request: AdvisorRequest; pseudonyms: Pseudonyms } {
  const pseudonyms: Pseudonyms = { party: new Map(), driver: new Map(), stop: new Map() };
  const legs = [...input.legs].sort((a, b) => a.legId < b.legId ? -1 : 1);
  const offers = [...input.offers].sort((a, b) => a.offerId < b.offerId ? -1 : 1);
  legs.forEach((leg, index) => pseudonyms.party.set(leg.legId, `p${index + 1}`));
  offers.forEach((offer, index) => pseudonyms.driver.set(offer.offerId, `d${index + 1}`));
  const stopOf = (key: string) => {
    if (!pseudonyms.stop.has(key)) pseudonyms.stop.set(key, `s${pseudonyms.stop.size + 1}`);
    return pseudonyms.stop.get(key)!;
  };
  const buckets = [...new Set(offers.map((offer) => offer.departureBucket))].sort();
  const bucketOf = (bucket: string) => `b${buckets.indexOf(bucket) + 1}`;
  const places = [
    ...offers.flatMap((offer) => offer.origin === "at_venue" ? [] : [{ key: `driver:${offer.offerId}`, ref: offer.origin }]),
    ...legs.flatMap((leg) => leg.place === null ? [] : [{ key: `party:${leg.legId}`, ref: leg.place }]),
    { key: "venue", ref: input.venue },
  ];
  const minutes: AdvisorPayload["minutes"] = [];
  for (const from of places) for (const to of places) for (const bucket of buckets) {
    if (from.key === to.key) continue;
    const lookup = input.matrix.lookup(from.ref, to.ref, bucket);
    if (lookup.minutes !== null) minutes.push({ from: stopOf(from.key), to: stopOf(to.key), bucket: bucketOf(bucket), minutes: lookup.minutes, quality: lookup.quality });
  }
  const payload: AdvisorPayload = {
    run_ref: runRef,
    venue: stopOf("venue"),
    minutes,
    parties: legs.map((leg) => ({
      party: pseudonyms.party.get(leg.legId)!, stop: leg.place === null ? null : stopOf(`party:${leg.legId}`),
      direction: leg.direction, size: leg.members.length, required: leg.required, flagged: leg.speakerFlag,
      needs_restraint: leg.members.filter((member) => member.restraint !== null).length,
    })),
    drivers: offers.map((offer) => ({
      driver: pseudonyms.driver.get(offer.offerId)!, origin: offer.origin === "at_venue" ? null : stopOf(`driver:${offer.offerId}`),
      bucket: bucketOf(offer.departureBucket), direction: offer.direction,
      rider_seats: offer.vehicle.declaredSeats === null ? null : offer.vehicle.declaredSeats - 1 - offer.rideAlongs.length - offer.rideAlongs.reduce((sum, p) => sum + p.seatOccupyingEquipment, 0),
      tier: offer.tier,
    })),
    plan: base.assignments.map((assignment) => ({ driver: pseudonyms.driver.get(assignment.offerId)!, parties: assignment.legIds.map((legId) => pseudonyms.party.get(legId)!) })),
    objective: { keys: [...OBJECTIVE_KEYS], value: [...base.objective] },
  };
  const names = [...new Set(fieldNames(payload))].sort();
  // Include the revision in the opaque response binding, never as a raw model field.
  const digest = createHash("sha256").update(canonical({ payload, revision: input.inputVersion, modelId })).digest("hex");
  return { request: freeze({ payload, fieldNames: names, digest, modelId }), pseudonyms };
}

// The port returns JSON text, so model data cannot contain executable JS accessors/proxies.
function parseProposal(text: string, request: AdvisorRequest, aliases: Pseudonyms): { routes: { offerId: string; legIds: string[] }[] } | "stale_candidate" | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const envelope = raw as Record<string, unknown>;
  if (Object.keys(envelope).sort().join(",") !== "digest,routes" || !Array.isArray(envelope.routes)) return null;
  if (envelope.digest !== request.digest) return "stale_candidate";
  if (envelope.routes.length > aliases.driver.size) return null;
  const drivers = new Map([...aliases.driver].map(([real, alias]) => [alias, real]));
  const parties = new Map([...aliases.party].map(([real, alias]) => [alias, real]));
  const routes: { offerId: string; legIds: string[] }[] = [];
  for (const value of envelope.routes) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const route = value as Record<string, unknown>;
    if (Object.keys(route).sort().join(",") !== "driver,parties" || typeof route.driver !== "string" || !Array.isArray(route.parties)) return null;
    const offerId = drivers.get(route.driver);
    if (!offerId || route.parties.length === 0 || route.parties.length > aliases.party.size) return null;
    const legIds: string[] = [];
    for (const alias of route.parties) {
      const legId = typeof alias === "string" ? parties.get(alias) : undefined;
      if (!legId) return null;
      legIds.push(legId);
    }
    routes.push({ offerId, legIds });
  }
  return { routes };
}

export async function runAdvisor(port: AdvisorPort, input: MatchInput, base: MatchResult, context: AdvisorRunContext): Promise<AdvisorRun> {
  const startedAt = performance.now();
  const reject = (rule_class: RunnerRule): AdvisorRun => ({ baseline: base, advice: {
    published: false, record: { rule_class, run_ref: context.runRef, tenant: context.tenant, at: context.now() },
  } });
  if (context.authority !== "advise_only") return reject("disabled");
  if (base.inputVersion !== input.inputVersion) return reject("stale_candidate");
  if (!context.modelId.trim() || context.modelId !== port.modelId || !Number.isFinite(context.timeoutMs ?? ADVISOR_DEFAULT_TIMEOUT_MS) || (context.timeoutMs ?? 1) <= 0) return reject("invalid_configuration");
  // One elapsed budget includes construction, callback work, parsing and the gate.
  // The genuine caller clock separately bounds dispatch/wait/acceptance at T-150.
  const deadline = startedAt + Math.min(context.timeoutMs ?? ADVISOR_DEFAULT_TIMEOUT_MS, ADVISOR_DEFAULT_TIMEOUT_MS);
  const instant = (value: string) => /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : Number.NaN;
  const cutoff = instant(context.meetingAt) - 150 * 60_000;
  const at = instant(context.now());
  if (!Number.isFinite(cutoff) || !Number.isFinite(at)) return reject("invalid_configuration");
  if (at >= cutoff) return reject("outside_window");
  const { request, pseudonyms } = buildAdvisorRequest(input, base, context.runRef, context.modelId);
  if (performance.now() >= deadline) return reject("timeout");
  const dispatchAt = instant(context.now());
  if (!Number.isFinite(dispatchAt)) return reject("invalid_configuration");
  if (dispatchAt >= cutoff) return reject("outside_window");
  if (context.authority !== "advise_only") return reject("disabled");
  const abort = new AbortController();
  const timedOut = Symbol("timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let raw: string | typeof timedOut;
  try {
    const remainingMs = Math.min(deadline - performance.now(), cutoff - dispatchAt);
    if (remainingMs <= 0) return reject("timeout");
    const timeout = new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), remainingMs);
    });
    raw = await Promise.race([port.propose(request, { signal: abort.signal }), timeout]);
  } catch { return reject(performance.now() >= deadline ? "timeout" : "model_error"); }
  finally { clearTimeout(timer); abort.abort(); }
  // A resolved microtask can beat an overdue timer when the port blocks the loop.
  if (raw === timedOut || performance.now() >= deadline) return reject("timeout");
  if (context.authority !== "advise_only") return reject("disabled");
  // A result arriving at/after T-150 cannot publish advice, even if sent earlier.
  const finishedAt = instant(context.now());
  if (!Number.isFinite(finishedAt)) return reject("invalid_configuration");
  if (finishedAt >= cutoff) return reject("outside_window");
  if (typeof raw !== "string") return reject("invalid");
  const parsed = parseProposal(raw, request, pseudonyms);
  if (performance.now() >= deadline) return reject("timeout");
  if (parsed === null) return reject("invalid");
  if (parsed === "stale_candidate") return reject(parsed);
  const advice = gateProposal(input, base, parsed.routes, context);
  if (performance.now() >= deadline) return reject("timeout");
  if (context.authority !== "advise_only") return reject("disabled");
  const acceptedAt = instant(context.now());
  if (!Number.isFinite(acceptedAt)) return reject("invalid_configuration");
  if (acceptedAt >= cutoff) return reject("outside_window");
  if (performance.now() >= deadline) return reject("timeout");
  return { baseline: base, advice };
}
