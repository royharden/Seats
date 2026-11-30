/** Focused client/controller construction checks. No browser journey or external OTP claim. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccountClient, ENTRY_UNAVAILABLE, type AccountClient, type PersonFacts } from "./client.ts";
import { createEntryController } from "./controller.ts";
import { createFactsController } from "../household/controller.ts";

const facts: PersonFacts = { personId: "p1", revision: 7, birthDate: null, sex: "unspecified", carSeatNeed: "unknown" };
function client(overrides: Partial<AccountClient> = {}): AccountClient {
  return {
    start: async () => ({ status: "code-requested", challengeId: "challenge-secret" }), verify: async () => ({ status: "authenticated" }),
    submitJoin: async () => ({ statusToken: "approval-secret", message: "Waiting for approval." }),
    joinStatus: async () => ({ state: "approved", message: "Approved. Sign in to finish." }), acceptJoin: async () => ({ personId: "p1" }),
    ownJoin: async () => ({ state: "none", message: "No join request is waiting for this number." }),
    me: async () => ({ personId: "p1", givenName: "Mia" }), facts: async () => facts, updateFacts: async () => ({ revision: 8 }), ...overrides,
  };
}
const join = { code: "community-code", givenName: "Mia", birthDate: "1990-01-01", phone: "+15550000001" };

test("same-origin client keeps secrets in bodies, uses no-store and fresh CSRF on signed-in changes", async () => {
  const calls: Array<{ path: string; init: RequestInit }> = [];
  const fakeFetch = (async (path: string, init: RequestInit) => {
    calls.push({ path, init });
    return new Response(JSON.stringify(path === "/v1/auth/csrf" ? { csrfToken: "csrf-fresh" } : path.endsWith("/start") ? { status: "code-requested", challengeId: "c" } : { value: { revision: 8 } }), { status: 200 });
  }) as typeof fetch;
  const api = createAccountClient({ wardId: "ward", fetch: fakeFetch });
  await api.start({ flow: "signin", phone: join.phone }); await api.submitJoin(join); await api.joinStatus("approval-secret");
  await api.acceptJoin("approval-secret", { rider: true, driver: false });
  await api.updateFacts("p1", 7, { birthDate: null, sex: null, carSeatNeed: "not-sure" });
  assert.equal(calls.filter((c) => c.path === "/v1/auth/csrf").length, 5);
  for (const { path, init } of calls) {
    assert.ok(path.startsWith("/v1/")); assert.ok(!path.includes("secret")); assert.equal(init.credentials, "same-origin"); assert.equal(init.cache, "no-store"); assert.equal(init.redirect, "error");
    assert.equal((init.headers as Record<string, string>)["x-seats-ward"], "ward");
  }
  const accepted = calls.find((c) => c.path.endsWith("/accept-join"))!;
  assert.equal((accepted.init.headers as Record<string, string>)["x-seats-csrf"], "csrf-fresh");
  assert.deepEqual(JSON.parse(accepted.init.body as string), { statusToken: "approval-secret", roles: { rider: true, driver: false } });
});

test("public entry omits CSRF only after explicit signed-out 401; existing-cookie failure never falls back", async () => {
  for (const status of [401, 403, 500]) {
    const mutations: RequestInit[] = [];
    const api = createAccountClient({ wardId: "ward", fetch: (async (path: string, init: RequestInit) => {
      if (path === "/v1/auth/csrf") return new Response("{}", { status });
      mutations.push(init); return new Response(JSON.stringify({ status: "code-requested", challengeId: "c" }), { status: 200 });
    }) as typeof fetch });
    const result = api.start({ flow: "signup", phone: join.phone });
    if (status === 401) { await result; assert.equal(mutations.length, 1); assert.equal((mutations[0]!.headers as Record<string, string>)["x-seats-csrf"], undefined); }
    else { await assert.rejects(result, { message: ENTRY_UNAVAILABLE }); assert.equal(mutations.length, 0); }
  }
});

test("client refuses missing CSRF without sending a mutation and discards server error text", async () => {
  let mutations = 0;
  const api = createAccountClient({ wardId: "ward", fetch: (async (path: string) => {
    if (path !== "/v1/auth/csrf") mutations++;
    return new Response(JSON.stringify(path === "/v1/auth/csrf" ? {} : { personName: "private other person" }), { status: path === "/v1/auth/csrf" ? 200 : 403 });
  }) as typeof fetch });
  await assert.rejects(api.acceptJoin("secret", { rider: true, driver: false }), { message: ENTRY_UNAVAILABLE });
  assert.equal(mutations, 0);
  await assert.rejects(api.me(), { message: ENTRY_UNAVAILABLE });
});

test("signup, approval, sign-in and membership acceptance are separate, with chosen roles only", async () => {
  const accepted: unknown[] = [];
  const controller = createEntryController(client({ acceptJoin: async (...input) => { accepted.push(input); } }), () => {});
  await controller.start({ flow: "signup", phone: join.phone }); await controller.verify("123456");
  assert.equal(controller.state.phase, "join"); assert.equal(controller.state.profile, undefined);
  await controller.submitJoin(join); assert.equal(controller.state.phase, "waiting");
  await controller.accept({ rider: true, driver: true }); assert.equal(accepted.length, 0);
  await controller.checkApproval(); assert.equal(controller.state.phase, "approved");
  await controller.accept({ rider: true, driver: false });
  assert.deepEqual(accepted, [["approval-secret", { rider: true, driver: false }]]);
  assert.equal(controller.state.phase, "member"); assert.match(controller.state.message, /separate next steps/);
  assert.ok(!JSON.stringify(controller.state).includes("secret"));
});

test("signed-out approved request requires phone verification before accepting", async () => {
  let accepted = 0;
  const controller = createEntryController(client({ acceptJoin: async () => { accepted++; } }), () => {});
  await controller.submitJoin(join); await controller.checkApproval(); await controller.accept({ rider: true, driver: false });
  assert.equal(accepted, 0);
  controller.select("signin"); await controller.start({ flow: "signin", phone: join.phone }); await controller.verify("123456");
  assert.equal(controller.state.phase, "approved"); assert.equal(controller.state.authenticated, true);
  await controller.accept({ rider: true, driver: false }); assert.equal(accepted, 1);
});

test("unknown-account and revoked access clear private profile with neutral text", async () => {
  let authorized = true;
  const controller = createEntryController(client({ me: async () => { if (!authorized) throw new Error("private identity"); return { personId: "p1", givenName: "Mia" }; } }), () => {});
  await controller.refresh(); assert.equal(controller.state.profile?.givenName, "Mia"); authorized = false;
  await controller.refresh(); assert.equal(controller.state.phase, "unavailable"); assert.equal(controller.state.profile, undefined);
  assert.equal(controller.state.authenticated, false); assert.equal(controller.state.message, ENTRY_UNAVAILABLE);
  await controller.start({ flow: "signin", phone: join.phone }); await controller.verify("123456");
  assert.equal(controller.state.message, ENTRY_UNAVAILABLE); assert.equal(controller.state.profile, undefined);
});

test("late profile/start responses cannot resurrect a cleared or disposed account view", async () => {
  let resolve!: (value: { personId: string; givenName: string }) => void;
  const controller = createEntryController(client({ me: () => new Promise((r) => { resolve = r; }) }), () => {});
  const pending = controller.refresh(); controller.clear(); resolve({ personId: "p1", givenName: "Private" }); await pending;
  assert.equal(controller.state.phase, "entry"); assert.equal(controller.state.profile, undefined);
  const next = controller.refresh(); controller.dispose(); resolve({ personId: "p1", givenName: "Private" }); await next;
  assert.equal(controller.state.profile, undefined);
});

test("duplicate acceptance is suppressed while in flight and fails closed when approval is stale", async () => {
  let accepted = 0; let reject!: (error: Error) => void;
  const controller = createEntryController(client({ acceptJoin: () => { accepted++; return new Promise((_r, fail) => { reject = fail; }); } }), () => {});
  await controller.start({ flow: "signup", phone: join.phone }); await controller.verify("123456"); await controller.submitJoin(join); await controller.checkApproval();
  const first = controller.accept({ rider: true, driver: false }); await controller.accept({ rider: true, driver: false }); assert.equal(accepted, 1);
  reject(new Error("approval revoked")); await first; assert.equal(controller.state.phase, "unavailable"); assert.equal(controller.state.profile, undefined);
});

test("facts editor sends observed revision and unknown facts faithfully, then reauthorizes", async () => {
  let reads = 0; const writes: unknown[] = [];
  const controller = createFactsController(client({ facts: async () => ({ ...facts, revision: 7 + reads++ }), updateFacts: async (...args) => { writes.push(args); return { revision: 8 }; } }), "p1", () => {});
  await controller.refresh(); const patch = { birthDate: null, sex: null, carSeatNeed: "not-sure" } as const;
  await controller.save(patch); assert.deepEqual(writes, [["p1", 7, patch]]); assert.equal(controller.state.facts?.revision, 8); assert.equal(reads, 2);
});

test("guardian-at18 denial, removed authority and stale revisions erase facts and prohibit cached saves", async () => {
  for (const failure of ["guardian ended at18", "removed household", "version conflict"]) {
    let writes = 0;
    const controller = createFactsController(client({ updateFacts: async () => { writes++; throw new Error(failure); } }), "p1", () => {});
    await controller.refresh(); await controller.save({ birthDate: null, sex: null, carSeatNeed: "not-sure" });
    assert.equal(controller.state.facts, undefined); assert.equal(controller.state.message, ENTRY_UNAVAILABLE);
    await controller.save({ birthDate: null, sex: null, carSeatNeed: "not-sure" }); assert.equal(writes, 1);
  }
});

test("late household read cannot restore cleared facts", async () => {
  let resolve!: (value: PersonFacts) => void;
  const controller = createFactsController(client({ facts: () => new Promise((r) => { resolve = r; }) }), "p1", () => {});
  const pending = controller.refresh(); controller.clear(); resolve(facts); await pending; assert.equal(controller.state.facts, undefined);
});

test("an applicant who lost the page signs up again and returns to their own waiting request, then accepts without a token", async () => {
  const accepted: Array<string | null> = []; let own: "waiting" | "approved" | "none" = "waiting";
  const api = client({ ownJoin: async () => ({ state: own, message: own === "approved" ? "Approved." : own === "waiting" ? "Waiting for approval" : "No join request is waiting for this number." }),
    submitJoin: async () => { throw Error("a second join request must not be sent"); }, joinStatus: async () => { throw Error("no token exists"); },
    acceptJoin: async (token) => { accepted.push(token); return { personId: "p1" }; } });
  const controller = createEntryController(api, () => {});
  controller.select("signup"); await controller.start({ flow: "signup", phone: join.phone }); await controller.verify("123456");
  assert.equal(controller.state.phase, "waiting"); assert.equal(controller.state.authenticated, true);
  await controller.accept({ rider: true, driver: false }); assert.deepEqual(accepted, [], "waiting cannot accept");
  own = "approved"; await controller.checkApproval(); assert.equal(controller.state.phase, "approved");
  await controller.accept({ rider: true, driver: false }); assert.deepEqual(accepted, [null]); assert.equal(controller.state.phase, "member");
  // Accepted: the own-request path is forgotten.
  await controller.checkApproval(); assert.equal(controller.state.phase, "member");
});
test("signing in as a not-yet-member shows the own request; with none it stays unavailable; a closed request returns to the join form", async () => {
  const waiting = createEntryController(client({ me: async () => { throw Error("not a member"); }, ownJoin: async () => ({ state: "approved", message: "Approved." }) }), () => {});
  waiting.select("signin"); await waiting.start({ flow: "signin", phone: join.phone }); await waiting.verify("123456");
  assert.equal(waiting.state.phase, "approved"); assert.equal(waiting.state.authenticated, true);
  const nobody = createEntryController(client({ me: async () => { throw Error("not a member"); } }), () => {});
  nobody.select("signin"); await nobody.start({ flow: "signin", phone: join.phone }); await nobody.verify("123456");
  assert.equal(nobody.state.phase, "unavailable"); assert.equal(nobody.state.message, ENTRY_UNAVAILABLE);
  let own: "waiting" | "none" = "waiting";
  const closed = createEntryController(client({ ownJoin: async () => ({ state: own, message: "status" }) }), () => {});
  closed.select("signup"); await closed.start({ flow: "signup", phone: join.phone }); await closed.verify("123456");
  assert.equal(closed.state.phase, "waiting"); own = "none"; await closed.checkApproval(); assert.equal(closed.state.phase, "join");
  await closed.accept({ rider: true, driver: false }); assert.equal(closed.state.phase, "join");
});
test("a sign-up whose own-request question fails still gets the join form; a member signing in is never asked", async () => {
  let asked = 0;
  const failing = createEntryController(client({ ownJoin: async () => { asked++; throw Error("offline"); } }), () => {});
  failing.select("signup"); await failing.start({ flow: "signup", phone: join.phone }); await failing.verify("123456");
  assert.equal(failing.state.phase, "join"); assert.equal(asked, 1);
  const member = createEntryController(client({ ownJoin: async () => { asked++; return { state: "waiting", message: "x" }; } }), () => {});
  member.select("signin"); await member.start({ flow: "signin", phone: join.phone }); await member.verify("123456");
  assert.equal(member.state.phase, "member"); assert.equal(asked, 1);
});
