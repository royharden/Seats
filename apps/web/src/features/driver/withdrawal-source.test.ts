import assert from "node:assert/strict";
import { test } from "node:test";
import type { OfferTransportOptions } from "./offer-source.ts";
import { createWithdrawalSource, type WithdrawalTarget } from "./withdrawal-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const target: WithdrawalTarget = { occurrenceId: id(1), offerId: id(2), expectedVersion: 7 };
const saved = () => Response.json({ family: "committed", offerId: id(2), commandId: id(4), committedVersion: 8 }, { status: 201 });
function source(extra: Partial<OfferTransportOptions> = {}) {
  return createWithdrawalSource({ currentWard: () => id(3), currentSessionGeneration: () => "own-v1",
    lifecycleSignal: new AbortController().signal, csrf: async () => "csrf", newCommandId: () => id(4), ...extra });
}

test("withdrawal retries one immutable body and URL after lost commit and later denial", async () => {
  const bodies: string[] = [], urls: string[] = []; let keys = 0;
  const s = source({ newCommandId: () => { keys++; return id(4); }, fetcher: async (url, init) => {
    bodies.push(String(init?.body)); urls.push(String(url));
    assert.equal(init?.credentials, "same-origin"); assert.equal(init?.cache, "no-store"); assert.equal(init?.redirect, "error");
    assert.equal((init?.headers as Record<string, string>)["x-seats-csrf"], "csrf");
    if (bodies.length === 1) throw Error("reply lost after possible commit");
    if (bodies.length === 2) return Response.json({ family: "forbidden" }, { status: 403 });
    return saved();
  } });
  assert.deepEqual(await s.withdraw(target), { kind: "uncertain" });
  for (const changed of [{ ...target, offerId: id(9) }, { ...target, occurrenceId: id(9) }, { ...target, expectedVersion: 8 }])
    assert.deepEqual(await s.withdraw(changed), { kind: "refused", family: "resolve_previous_withdrawal" });
  assert.deepEqual(await s.withdraw(target), { kind: "uncertain" });
  assert.deepEqual(await s.withdraw(target), { kind: "saved", offerId: id(2), version: 8 });
  assert.equal(keys, 1); assert.equal(bodies.length, 3); assert.equal(new Set(bodies).size, 1); assert.equal(new Set(urls).size, 1);
  assert.equal(urls[0], `/v1/supply/offers/${id(2)}/withdraw`);
  assert.deepEqual(JSON.parse(bodies[0]!), { command_id: id(4), tenant_context: id(3), expected_version: 7,
    payload: { occurrence_id: id(1), offer_id: id(2) } });
  assert.equal(s.hasUncertainIntent(), false);
});

test("caller mutation during CSRF cannot change withdrawal target, version or URL", async () => {
  const draft = { ...target }; let body = "", url = "";
  const s = source({ csrf: async () => { draft.offerId = id(9); draft.occurrenceId = id(8); draft.expectedVersion = 99; return "csrf"; },
    fetcher: async (value, init) => { url = String(value); body = String(init?.body); return saved(); } });
  assert.equal((await s.withdraw(draft)).kind, "saved");
  assert.equal(url, `/v1/supply/offers/${id(2)}/withdraw`); assert.equal(JSON.parse(body).expected_version, 7);
  assert.deepEqual(JSON.parse(body).payload, { occurrence_id: id(1), offer_id: id(2) });
});

for (const change of ["ward", "generation", "abort"] as const) test(`${change} during withdrawal CSRF prevents dispatch`, async () => {
  let ward = id(3), generation = "own-v1", posts = 0; const abort = new AbortController();
  const s = source({ currentWard: () => ward, currentSessionGeneration: () => generation, lifecycleSignal: abort.signal,
    csrf: async () => { if (change === "ward") ward = id(9); if (change === "generation") generation = "other"; if (change === "abort") abort.abort(); return "csrf"; },
    fetcher: async () => { posts++; return saved(); } });
  assert.deepEqual(await s.withdraw(target), { kind: "refused", family: "forbidden" });
  assert.equal(posts, 0); assert.equal(s.hasUncertainIntent(), false);
});

test("session change after dispatch cannot publish a foreign receipt or replace original uncertainty", async () => {
  let generation = "own-v1", posts = 0;
  const s = source({ currentSessionGeneration: () => generation, fetcher: async () => { posts++; generation = "new"; return saved(); } });
  assert.deepEqual(await s.withdraw(target), { kind: "refused", family: "forbidden" });
  assert.equal(s.hasUncertainIntent(), true);
  assert.deepEqual(await s.withdraw(target), { kind: "refused", family: "resolve_previous_withdrawal" }); assert.equal(posts, 1);
});

test("wrong offer, wrong command, nonadvancing version and malformed success never confirm withdrawal", async () => {
  for (const body of [
    { family: "committed", offerId: id(9), commandId: id(4), committedVersion: 8 },
    { family: "committed", offerId: id(2), commandId: id(9), committedVersion: 8 },
    { family: "committed", offerId: id(2), commandId: id(4), committedVersion: 7 },
    { family: "committed" }, { family: "missing_fact" }, [], null,
  ]) {
    const s = source({ fetcher: async () => Response.json(body) });
    assert.deepEqual(await s.withdraw(target), { kind: "uncertain" }); assert.equal(s.hasUncertainIntent(), true);
  }
});

test("published or unknown custody is a definite refusal, never a client-side release", async () => {
  const s = source({ fetcher: async () => Response.json({ family: "missing_fact" }, { status: 422 }) });
  assert.deepEqual(await s.withdraw(target), { kind: "refused", family: "missing_fact" }); assert.equal(s.hasUncertainIntent(), false);
});

test("invalid target and missing CSRF never post; missing CSRF on retry retains uncertainty", async () => {
  let posts = 0, token: string | null = null;
  const s = source({ csrf: async () => token, fetcher: async () => { posts++; throw Error("reply lost"); } });
  for (const value of [{ ...target, offerId: "typed name" }, { ...target, occurrenceId: "bad" }, { ...target, expectedVersion: -1 }])
    assert.deepEqual(await s.withdraw(value), { kind: "refused", family: "invalid_request" });
  assert.equal(posts, 0); assert.deepEqual(await s.withdraw(target), { kind: "refused", family: "csrf_unavailable" });
  assert.equal(s.hasUncertainIntent(), false);
  token = "csrf"; assert.deepEqual(await s.withdraw(target), { kind: "uncertain" });
  token = null; assert.deepEqual(await s.withdraw(target), { kind: "uncertain" }); assert.equal(posts, 1); assert.equal(s.hasUncertainIntent(), true);
});

test("overlapping clicks cannot allocate a second withdrawal command", async () => {
  let finish!: (value: string) => void, keys = 0;
  const s = source({ newCommandId: () => { keys++; return id(4); }, csrf: () => new Promise(resolve => { finish = resolve; }), fetcher: async () => saved() });
  const pending = s.withdraw(target); assert.deepEqual(await s.withdraw(target), { kind: "pending" });
  finish("csrf"); assert.equal((await pending).kind, "saved"); assert.equal(keys, 1);
});
