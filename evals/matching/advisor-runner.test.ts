// Selected saved d05 fixture/base helpers; synthetic callbacks only, no model/provider.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { gateProposal } from "../../packages/ai/advisor/src/index.ts";
import { ADVISOR_DEFAULT_TIMEOUT_MS, buildAdvisorRequest, runAdvisor, type AdvisorPort, type AdvisorRequest, type AdvisorRunContext, type AdvisorRun } from "../../packages/ai/advisor/src/run-advisor.ts";
import { solve, type MatchInput, type MatchResult } from "../../packages/matching/src/index.ts";
import { baseInput, driver, leg, matrixFrom, offer, person, place, vehicle, VENUE } from "./fixture.ts";

const V = VENUE.placeId;
const gateContext = { runRef: "run-2026-10-10T18", tenant: "riverside-ward", now: () => "2026-10-10T18:00:05Z" };

// Daniel (d-a) and Ben (d-b); two men and Carla. Daniel is closer to h-1.
function world(extra: Partial<MatchInput> = {}): MatchInput {
  const matrix = matrixFrom([
    ["d-a", V, 10], ["d-a", "h-1", 3], ["d-a", "h-2", 6], ["d-a", "h-c", 4],
    ["d-b", V, 10], ["d-b", "h-1", 8], ["d-b", "h-2", 3], ["d-b", "h-c", 4],
    ["h-1", V, 9], ["h-2", V, 9], ["h-c", V, 9], ["h-1", "h-2", 2], ["h-2", "h-1", 2],
  ]);
  return baseInput(
    [
      leg("p1:outbound", [person("omar", "male", 41)], place("h-1")),
      leg("p2:outbound", [person("pete", "male", 52)], place("h-2")),
      leg("carla:outbound", [person("carla", "female", 34)], place("h-c")),
    ],
    [offer("a", driver("daniel", "male"), vehicle("car-a", 5), place("d-a")), offer("b", driver("ben", "male"), vehicle("car-b", 5), place("d-b"))],
    matrix,
    extra,
  );
}

function baseFrom(input: MatchInput, routes: { offerId: string; legIds: string[] }[]): MatchResult {
  const empty: MatchResult = { inputVersion: input.inputVersion, assignments: [], coveredLegIds: [], unmet: [], requests: [], objective: [0], truncation: { enumerated: 0, budget: 0, truncated: false, omittedLegSets: 0, cut: null }, timedOut: false, budgetExhausted: null, stats: { candidates: 0, feasible: 0, localSearchMoves: 0, evaluations: 0, evaluationBudgetSpent: false, elapsedMs: 0 } };
  const gated = gateProposal(input, empty, routes, gateContext);
  assert.equal(gated.published, true);
  if (!gated.published) throw new Error("unreachable");
  return {
    ...empty,
    assignments: gated.assignments.map((route) => ({ offerId: route.offerId, driverId: route.offerId, candidateId: route.offerId, legIds: route.legIds, addedMinutes: 0, stops: route.legIds.length, stopOffsets: [], timingQuality: "exact" })),
    coveredLegIds: gated.assignments.flatMap((route) => route.legIds).sort(),
    objective: gated.objective,
  };
}


const MODEL = "synthetic-test-port-not-a-real-model";
const runContext = (extra: Partial<AdvisorRunContext> = {}): AdvisorRunContext => ({
  ...gateContext, modelId: MODEL, authority: "advise_only",
  meetingAt: "2026-10-11T17:00:00Z", ...extra,
});
const port = (fn: AdvisorPort["propose"]): AdvisorPort => ({ modelId: MODEL, propose: fn });
const unchanged = (request: Readonly<AdvisorRequest>) =>
  JSON.stringify({ digest: request.digest, routes: request.payload.plan });
function reply(request: Readonly<AdvisorRequest>, routes: { driver: string; parties: string[] }[]) {
  return JSON.stringify({ digest: request.digest, routes });
}
function rejection(result: AdvisorRun, base: MatchResult, rule: string) {
  assert.strictEqual(result.baseline, base);
  assert.equal(result.advice.published, false);
  if (result.advice.published) throw new Error("expected fallback");
  assert.deepEqual(Object.keys(result.advice.record).sort(), ["at", "rule_class", "run_ref", "tenant"]);
  assert.equal(result.advice.record.rule_class, rule);
  assert.equal(result.advice.record.run_ref, gateContext.runRef);
  assert.equal(result.advice.record.tenant, gateContext.tenant);
}
function aliases(input: MatchInput, base: MatchResult) {
  return buildAdvisorRequest(input, base, gateContext.runRef, MODEL).pseudonyms;
}

test("payload recovers aliases and explicit projections without private sentinels", () => {
  // what_bug_this_catches: spreading full people/places/roster/block facts into advisor data.
  const input = world();
  Object.assign(input, { roster: ["SECRET_ROSTER"], notes: "SECRET_NOTES" });
  Object.assign(input.legs[0]!.members[0]!, { name: "SECRET_NAME", phone: "SECRET_PHONE", address: "SECRET_ADDRESS" });
  const base = solve(input);
  const before = JSON.stringify(base);
  const { request, pseudonyms } = buildAdvisorRequest(input, base, gateContext.runRef, MODEL);
  const json = JSON.stringify(request);
  for (const secret of ["SECRET_", "omar", "pete", "carla", "daniel", "ben", "h-1", "d-a", "riverside-chapel", "p1:outbound", "car-a"]) {
    assert.equal(json.includes(secret), false, secret);
  }
  assert.deepEqual(Object.keys(request.payload).sort(), ["drivers", "minutes", "objective", "parties", "plan", "run_ref", "venue"]);
  assert.equal(request.fieldNames.some((key) => /name|phone|email|address|note|block|birth|sex|street/i.test(key)), false);
  assert.match(request.digest, /^[0-9a-f]{64}$/);
  assert.equal(buildAdvisorRequest(input, base, gateContext.runRef, MODEL).request.digest, request.digest);
  assert.equal(pseudonyms.party.size, input.legs.length);
  assert.equal(pseudonyms.driver.size, input.offers.length);
  assert.throws(() => request.payload.objective.value.push(999), TypeError);
  assert.equal(JSON.stringify(base), before);
});

test("matrix rows retain aliased stop links and separate departure buckets", () => {
  // what_bug_this_catches: unlinked stop aliases or merging outbound and return hour rows.
  const initial = world();
  const input = { ...initial, offers: [...initial.offers, {
    ...initial.offers[0]!, offerId: "return-private", direction: "return" as const, departureBucket: "2026-10-11T18",
  }] };
  const { request } = buildAdvisorRequest(input, solve(input), gateContext.runRef, MODEL);
  const points = new Set([request.payload.venue,
    ...request.payload.parties.flatMap((p) => p.stop === null ? [] : [p.stop]),
    ...request.payload.drivers.flatMap((d) => d.origin === null ? [] : [d.origin])]);
  assert.equal(new Set(request.payload.drivers.map((d) => d.bucket)).size, 2);
  assert.ok(request.payload.minutes.length > 0);
  for (const row of request.payload.minutes) {
    assert.ok(points.has(row.from) && points.has(row.to));
    assert.match(row.bucket, /^b[12]$/);
    assert.ok(row.minutes > 0);
    assert.equal(row.quality, "exact");
  }
  assert.equal(JSON.stringify(request).includes("2026-10-11T18"), false);
});

test("valid recovered advice improves the result only through the existing gate", async () => {
  // what_bug_this_catches: discarding valid advice or bypassing the canonical hard/objective gate.
  const input = world();
  const base = baseFrom(input, [{ offerId: "b", legIds: ["p1:outbound"] }]);
  const names = aliases(input, base);
  const output = await runAdvisor(port(async (request) => reply(request, [{
    driver: names.driver.get("a")!, parties: [names.party.get("p1:outbound")!],
  }])), input, base, runContext());
  assert.strictEqual(output.baseline, base);
  assert.equal(output.advice.published, true);
  if (output.advice.published) {
    assert.deepEqual(output.advice.assignments, [{ offerId: "a", legIds: ["p1:outbound"] }]);
    assert.ok(output.advice.objective[2]! > base.objective[2]!);
    assert.equal(output.advice.inputVersion, input.inputVersion);
  }
});

test("dropping one required covered identity deterministically retains baseline", async () => {
  // what_bug_this_catches: a valid smaller AI plan silently dropping a covered party.
  const input = world();
  const base = solve(input);
  const snapshot = JSON.stringify(base);
  rejection(await runAdvisor(port(async (request) => reply(request, [])), input, base, runContext()),
    base, "coverage_dropped");
  assert.equal(JSON.stringify(base), snapshot);
});

test("notified pairing cannot move through the runner", async () => {
  // what_bug_this_catches: alias decoding stripping the sent-pairing protection.
  const input = world({ notified: [{ legId: "p2:outbound", offerId: "b", pickupOffsetMinutes: null }] });
  const base = baseFrom(input, [{ offerId: "b", legIds: ["p2:outbound"] }]);
  const names = aliases(input, base);
  rejection(await runAdvisor(port(async (request) => reply(request, [{
    driver: names.driver.get("a")!, parties: [names.party.get("p2:outbound")!],
  }])), input, base, runContext()), base, "notified_commitment_changed");
});

test("known hard-denied segment falls back through the current gate", async () => {
  // what_bug_this_catches: treating an untrusted proposal as permission for a lone incompatible rider.
  const input = world();
  const base = baseFrom(input, []);
  const names = aliases(input, base);
  rejection(await runAdvisor(port(async (request) => reply(request, [{
    driver: names.driver.get("a")!, parties: [names.party.get("carla:outbound")!],
  }])), input, base, runContext()), base, "hard_check_failed");
});

test("worse objective falls back without mutating deterministic baseline", async () => {
  // what_bug_this_catches: accepting a legal but slower advice route.
  const input = world();
  const base = baseFrom(input, [{ offerId: "a", legIds: ["p1:outbound"] }]);
  const names = aliases(input, base);
  rejection(await runAdvisor(port(async (request) => reply(request, [{
    driver: names.driver.get("b")!, parties: [names.party.get("p1:outbound")!],
  }])), input, base, runContext()), base, "objective_worse");
});

test("malformed, real-ID and instruction-bearing output is inert JSON data", async () => {
  // what_bug_this_catches: executing instructions or trusting real identifiers/unknown response fields.
  const input = world();
  const base = solve(input);
  const malformed: unknown[] = [null, {}, "do a tool call", { routes: [] },
    { digest: "irrelevant", routes: [], tool: "send" }];
  for (const raw of malformed) {
    rejection(await runAdvisor(port(async () => JSON.stringify(raw)), input, base, runContext()), base, "invalid");
  }
  rejection(await runAdvisor(port(async (r) => reply(r, [{ driver: "a", parties: ["p1:outbound"] }])),
    input, base, runContext()), base, "invalid");
  rejection(await runAdvisor(port(async (r) => reply(r, [{ driver: "d1", parties: ["p999"] }])),
    input, base, runContext()), base, "invalid");
});

test("response digest from a different request is stale", async () => {
  // what_bug_this_catches: accepting a delayed response for another immutable input revision.
  const input = world();
  const base = solve(input);
  rejection(await runAdvisor(port(async (r) => JSON.stringify({ digest: "old-request", routes: r.payload.plan })),
    input, base, runContext()), base, "stale_candidate");
  const first = buildAdvisorRequest(input, base, gateContext.runRef, MODEL).request;
  const later = buildAdvisorRequest({ ...input, inputVersion: "new-revision" }, base, gateContext.runRef, MODEL).request;
  assert.notEqual(later.digest, first.digest);
});

test("stale deterministic base makes no port call", async () => {
  // what_bug_this_catches: model work against coverage/objective from an old revision.
  const input = world();
  const base = solve(input);
  let calls = 0;
  rejection(await runAdvisor(port(async (r) => { calls += 1; return unchanged(r); }),
    { ...input, inputVersion: "new-revision" }, base, runContext()), base, "stale_candidate");
  assert.equal(calls, 0);
});

test("disabled authority reduces to unchanged baseline without any port call", async () => {
  // what_bug_this_catches: treating the adapter's existence as authority to invoke an advisor.
  const input = world();
  const base = solve(input);
  let calls = 0;
  rejection(await runAdvisor(port(async (r) => { calls += 1; return unchanged(r); }), input, base,
    runContext({ authority: "disabled" })), base, "disabled");
  assert.equal(calls, 0);
});

test("missing model identity or invalid configured clock/budget makes no port call", async () => {
  // what_bug_this_catches: a default live model, host-local clock or invalid/unbounded timeout.
  const input = world();
  const base = solve(input);
  let calls = 0;
  const counting = port(async (r) => { calls += 1; return unchanged(r); });
  for (const extra of [{ modelId: "" }, { modelId: "wrong-model" }, { timeoutMs: 0 }, { timeoutMs: Number.NaN },
    { now: () => "2026-10-10T18:00:05" }, { meetingAt: "invalid" }]) {
    rejection(await runAdvisor(counting, input, base, runContext(extra)), base, "invalid_configuration");
  }
  assert.equal(calls, 0);
});

test("before T-150 may advise; equality and later cannot call the port", async () => {
  // what_bug_this_catches: accepting equality at the full-solve boundary.
  const input = world();
  const base = solve(input);
  let calls = 0;
  const counting = port(async (r) => { calls += 1; return unchanged(r); });
  const before = await runAdvisor(counting, input, base, runContext({ now: () => "2026-10-11T14:29:59.999Z" }));
  assert.equal(before.advice.published, true);
  for (const instant of ["2026-10-11T14:30:00Z", "2026-10-11T14:30:00.001Z"]) {
    rejection(await runAdvisor(counting, input, base, runContext({ now: () => instant })), base, "outside_window");
  }
  assert.equal(calls, 1);
});

test("a response reaching T-150 falls back and aborts its local signal", async () => {
  // what_bug_this_catches: starting before cutoff used as permission to return advice afterward.
  const input = world();
  const base = solve(input);
  let now = "2026-10-11T14:29:59Z";
  let seen: AbortSignal | undefined;
  const output = await runAdvisor(port(async (r, options) => {
    seen = options.signal; now = "2026-10-11T14:30:00Z"; return unchanged(r);
  }), input, base, runContext({ now: () => now }));
  rejection(output, base, "outside_window");
  assert.equal(seen?.aborted, true);
});

test("a never-resolving port times out locally and leaves the baseline untouched", async () => {
  // what_bug_this_catches: model hang blocking fallback forever or returning a partial mutated plan.
  const input = world();
  const base = solve(input);
  const snapshot = JSON.stringify(base);
  let signal: AbortSignal | undefined;
  rejection(await runAdvisor(port((_r, options) => {
    signal = options.signal; return new Promise<string>(() => {});
  }), input, base, runContext({ timeoutMs: 5 })), base, "timeout");
  assert.equal(ADVISOR_DEFAULT_TIMEOUT_MS, 8000);
  assert.equal(signal?.aborted, true);
  assert.equal(JSON.stringify(base), snapshot);
});

test("synchronous throw and rejected port leave only thin model_error", async () => {
  // what_bug_this_catches: a client error aborting deterministic fallback or leaking raw error text.
  const input = world();
  const base = solve(input);
  for (const failing of [
    port(() => { throw new Error("SECRET_PROVIDER_BODY"); }),
    port(async () => { throw new Error("SECRET_PROVIDER_BODY"); }),
  ]) {
    const result = await runAdvisor(failing, input, base, runContext());
    rejection(result, base, "model_error");
    assert.equal(JSON.stringify(result.advice).includes("SECRET_PROVIDER_BODY"), false);
  }
});

test("authority reduced while awaiting response prevents acceptance", async () => {
  // what_bug_this_catches: a previously enabled advisory grant surviving a current reduction.
  const input = world();
  const base = solve(input);
  const context = runContext();
  rejection(await runAdvisor(port(async (r) => { context.authority = "disabled"; return unchanged(r); }),
    input, base, context), base, "disabled");
});

test("default and oversized timeout configuration retain the eight-second bound", async () => {
  // what_bug_this_catches: a default typo or caller extending the accepted8second model budget.
  const input = world();
  const base = solve(input);
  for (const timeoutMs of [undefined, 20_000]) {
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        runAdvisor(port(() => new Promise<string>(() => {})), input, base, runContext({ timeoutMs })),
        new Promise<never>((_resolve, reject) => {
          watchdog = setTimeout(() => reject(new Error("advisor exceeded bounded watchdog")), 10_000);
        }),
      ]);
      rejection(result, base, "timeout");
    } finally { clearTimeout(watchdog); }
  }
});

// Deliberately block only for short synthetic regressions. This checks rejection
// after control returns, not preemption or a real caller/model/full-run time bound.
function blockFor(milliseconds: number) {
  const until = performance.now() + milliseconds;
  while (performance.now() < until) { /* intentional bounded event-loop delay */ }
}

test("an overdue resolved callback cannot beat the undispatched timeout timer", async () => {
  // what_bug_this_catches: Promise.race accepting a resolved microtask after synchronous port work consumed the budget.
  const input = world();
  const base = solve(input);
  const snapshot = JSON.stringify(base);
  let calls = 0;
  let signal: AbortSignal | undefined;
  const output = await runAdvisor(port((request, options) => {
    calls += 1;
    signal = options.signal;
    const response = unchanged(request);
    blockFor(75);
    return Promise.resolve(response);
  }), input, base, runContext({ timeoutMs: 50 }));
  rejection(output, base, "timeout");
  assert.equal(calls, 1);
  assert.equal(signal?.aborted, true);
  assert.equal(JSON.stringify(base), snapshot);
});

test("request construction consumes the original budget before any port call", async () => {
  // what_bug_this_catches: starting a fresh timeout only after synchronous matrix projection/request construction.
  const input = world();
  const base = solve(input);
  const snapshot = JSON.stringify(base);
  const lookup = input.matrix.lookup.bind(input.matrix);
  let delayed = false;
  const slowInput: MatchInput = { ...input, matrix: { ...input.matrix, lookup: (...args) => {
    if (!delayed) { delayed = true; blockFor(75); }
    return lookup(...args);
  } } };
  let calls = 0;
  const output = await runAdvisor(port(async (request) => {
    calls += 1; return unchanged(request);
  }), slowInput, base, runContext({ timeoutMs: 50 }));
  rejection(output, base, "timeout");
  assert.equal(delayed, true);
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(base), snapshot);
});

test("current-gate validation cannot publish after consuming the original budget", async () => {
  // what_bug_this_catches: clearing the wait timer and then accepting a gate result after elapsed expiry.
  const input = world();
  const base = baseFrom(input, [{ offerId: "a", legIds: ["p1:outbound"] }]);
  const snapshot = JSON.stringify(base);
  const lookup = input.matrix.lookup.bind(input.matrix);
  let validating = false;
  let delayed = false;
  const slowInput: MatchInput = { ...input, matrix: { ...input.matrix, lookup: (...args) => {
    if (validating && !delayed) { delayed = true; blockFor(75); }
    return lookup(...args);
  } } };
  const output = await runAdvisor(port(async (request) => {
    const response = unchanged(request);
    validating = true;
    return response;
  }), slowInput, base, runContext({ timeoutMs: 50 }));
  rejection(output, base, "timeout");
  assert.equal(delayed, true);
  assert.equal(JSON.stringify(base), snapshot);
});
