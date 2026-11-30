import type { LeaderCurrent, LeaderPublicationClient, PreparedPublication } from "./publication-client.ts";
export interface LeaderPublicationState {
  busy: boolean; phase: "loading" | "current" | "prepared" | "saved" | "denied" | "unavailable" | "uncertain";
  message: string; current?: LeaderCurrent; prepared?: PreparedPublication;
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const decimal = (v: unknown): v is string => typeof v === "string" && /^(0|[1-9]\d*)$/.test(v) && Number.isSafeInteger(Number(v));
export function isLeaderCurrent(v: unknown): v is LeaderCurrent {
  if (!object(v) || !decimal(v.tenantVersion) || !object(v.publication)) return false;
  const p = v.publication;
  if (!decimal(p.inputVersion) || !decimal(p.planRevision)) return false;
  if (p.kind === "no_plan") return p.planRevision === "0";
  return p.kind === "published" && typeof p.planId === "string" && Array.isArray(p.legs) && Array.isArray(p.unmet)
    && p.legs.every(l => object(l) && typeof l.requestId === "string" && (l.direction === "outbound" || l.direction === "return")
      && typeof l.assignmentId === "string" && typeof l.routeId === "string" && typeof l.driverPersonId === "string"
      && l.planRevision === p.planRevision && (l.ackStatus === "acknowledged" || l.ackStatus === "not_acknowledged"))
    && p.unmet.every(l => object(l) && typeof l.legId === "string" && typeof l.reason === "string" && typeof l.owner === "string");
}
function isPrepared(v: unknown): v is PreparedPublication {
  return object(v) && typeof v.proposalId === "string" && (v.mode === "weekly_automatic" || v.mode === "leader_event") && object(v.expected)
    && ["tenant", "input", "progress", "occurrence", "plan"].every(k => decimal((v.expected as Record<string, unknown>)[k]))
    && ["policy", "config"].every(k => typeof (v.expected as Record<string, unknown>)[k] === "string" && (v.expected as Record<string, unknown>)[k] !== "")
    && Number.isSafeInteger(v.coveredLegs) && Number(v.coveredLegs) >= 0 && Number.isSafeInteger(v.unmetLegs) && Number(v.unmetLegs) >= 0;
}
// Only an explicit supported refusal in a client-error response establishes no publication.
// Malformed 2xx bodies, unknown errors and lost responses may hide a committed command.
function isPublicationRefusal(status: number, body: unknown): boolean {
  return status >= 400 && status < 500 && object(body) && typeof body.family === "string"
    && ["forbidden", "version_conflict", "idempotency_conflict", "cutoff_closed", "time_unverified", "pairing_unavailable"].includes(body.family);
}

export function createLeaderPublicationController(client: LeaderPublicationClient, changed: (state: LeaderPublicationState) => void,
  commandId: () => string = () => crypto.randomUUID()) {
  let state: LeaderPublicationState = { busy: false, phase: "loading", message: "Load the current plan." };
  let generation = 0, live = true, uncertain = false;
  let pending: AbortController | undefined;
  const emit = () => { if (live) changed(structuredClone(state)); };
  const clear = () => { generation++; pending?.abort(); state = { busy: false, phase: uncertain ? "uncertain" : "denied", message: uncertain ? "Publication outcome uncertain. Ask a leader to reconcile the saved command before publishing again." : "Current access is required. Reload to continue." }; emit(); };
  const failure = (status: number, phase: "unavailable" | "uncertain" = "unavailable") => {
    state = { busy: false, phase: phase === "uncertain" ? phase : status === 401 || status === 403 ? "denied" : phase,
      message: phase === "uncertain" ? "Publication outcome uncertain. Do not publish again until the saved command is reconciled."
        : status === 401 || status === 403 ? "This leader view is not available. Sign in and check your current role."
          : "The current plan is unavailable. Reload current facts before trying again." };
  };
  async function run(action: "current" | "prepare" | "publish") {
    if (!live || state.busy || (uncertain && action !== "current")) return;
    const current = state.current, prepared = state.prepared;
    if ((action === "prepare" && !current) || (action === "publish" && !prepared)) return;
    const sequence = ++generation;
    pending?.abort(); pending = new AbortController(); const signal = pending.signal;
    // Erase earlier private data on every reauthorization, failure and navigation.
    state = { busy: true, phase: "loading", message: action === "publish" ? "Saving the validated plan…" : "Checking current facts…" }; emit();
    try {
      if (!live || sequence !== generation || signal.aborted) return;
      // Set custody before dispatch: clear/abort cannot prove the mutation did not commit.
      // Only a current, trustworthy receipt below can release it; late results stay fenced.
      if (action === "publish") uncertain = true;
      const response = action === "current" ? await client.current(signal) : action === "prepare" ? await client.prepare(current!.tenantVersion, signal) : await client.publish(structuredClone(prepared!), commandId(), signal);
      if (!live || sequence !== generation) return;
      if (response.status === 200 && action === "current" && isLeaderCurrent(response.body)) {
        state = { busy: false, phase: uncertain ? "uncertain" : "current", current: structuredClone(response.body),
          message: uncertain ? "Current plan refreshed. The uncertain command still needs reconciliation before another publication."
            : response.body.publication.kind === "no_plan" ? "No published plan yet." : "Plan saved. Message delivery and driver acknowledgement are separate." };
      } else if (response.status === 200 && action === "prepare" && isPrepared(response.body)) {
        state = { busy: false, phase: "prepared", prepared: structuredClone(response.body), message: "Preview ready. Publishing rechecks current facts and each leg." };
      } else if (response.status === 200 && action === "publish" && object(response.body)
        && (response.body.family === "committed" || response.body.family === "already_applied") && typeof response.body.planId === "string" && response.body.planId.trim() !== "") {
        uncertain = false;
        state = { busy: false, phase: "saved", message: "Plan saved. Text delivery is not confirmed. Reload to see current assignments." };
      } else {
        if (action === "publish" && isPublicationRefusal(response.status, response.body)) uncertain = false;
        failure(response.status, uncertain ? "uncertain" : "unavailable");
      }
    } catch {
      if (!live || sequence !== generation) return;
      uncertain ||= action === "publish"; failure(503, uncertain ? "uncertain" : "unavailable");
    }
    emit();
  }
  return { get state() { return structuredClone(state); }, refresh: () => run("current"), prepare: () => run("prepare"), publish: () => run("publish"), clear,
    dispose() { live = false; generation++; pending?.abort(); state = { busy: false, phase: "denied", message: "" }; } };
}
