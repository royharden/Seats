// The working-condition walkthrough: one continuous story over a running local mock stack.
//
//   pnpm local:walkthrough [stack]          (default seats-local, the stack `pnpm local:start` makes)
//
// It drives the app's own HTTP API through the web address, exactly as the browser does: a new member
// joins with the ward code and the leader approves; a driver offers and a rider asks for a ride; the
// leader publishes and the ride texts land in the fake inbox; the rider texts STOP and a later text to
// them is withheld; HELP gets the help reply. Each step prints in plain words.
//
// Every run makes new fictional people (unused numbers in +1 202 555 0100-0199) and uses the next
// two Sundays nobody has published yet, so it is safe to run again. Only the fictional sample ward is
// used; a stack with its own infra/local/ward.local.json, real sign-in codes or real texts is refused.
// The database is read to pick free numbers and Sundays and to show a text's stored state. It is
// written to directly in one case only: when the sample ward has no untouched Sundays left in the
// next four weeks, the documented seed (seed-ward.ts) adds a fresh fictional "Walkthrough Ward ...".
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import twilio from "twilio";
import { registerTwilioWebhookRoutes, TWILIO_INBOUND_PATH } from "../../../apps/api/src/routes/sms/twilio-webhooks.ts";
import { parseEnv } from "./reservation.ts";
import { SAMPLE_MEETINGHOUSE, SEED_DEFAULTS, seedWard, stackTarget } from "./seed-ward.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
// Fastify is the API package's dependency, not the workspace root's; load the API's own copy.
const Fastify = createRequire(path.join(here, "..", "..", "..", "apps", "api", "package.json"))("fastify") as typeof import("../../../apps/api/node_modules/fastify/fastify.js").default;
const say = (line = "") => process.stdout.write(`${line}\n`);
const step = (n: string, title: string) => { say(); say(`Step ${n}. ${title}`); };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Json = Record<string, unknown>;

/** Not available through the current product: said in plain words, the run goes on where it can. */
class NotAvailable extends Error {}

// ---------------------------------------------------------------- the fake inbox (sink)
interface SinkRecord { id: string; received_at: string; message: { to: string; body?: string; purpose?: string } }
async function sinkMessages(sinkOrigin: string, phone: string): Promise<SinkRecord[]> {
  const response = await fetch(`${sinkOrigin}/messages`, { cache: "no-store" });
  if (!response.ok) throw new Error(`the fake inbox answered ${response.status}`);
  const body = (await response.json()) as { messages?: SinkRecord[] };
  return (body.messages ?? []).filter((record) => record.message?.to === phone);
}
const notices = async (sinkOrigin: string, phone: string) =>
  (await sinkMessages(sinkOrigin, phone)).filter((record) => !/^MOCK OTP/.test(record.message.body ?? ""));

// ---------------------------------------------------------------- one signed-in person, over HTTP
class Person {
  private cookies = new Map<string, string>();
  personId = "";
  constructor(readonly name: string, readonly phone: string, private readonly origin: string, private readonly ward: string, private readonly sinkOrigin: string) {}

  async call(method: string, url: string, body?: unknown): Promise<Json> {
    const headers: Record<string, string> = { origin: this.origin, "x-seats-ward": this.ward };
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (method !== "GET" && this.cookies.size) {
      const csrf = await fetch(`${this.origin}/v1/auth/csrf`, { headers, cache: "no-store" });
      if (csrf.ok) headers["x-seats-csrf"] = ((await csrf.json()) as { csrfToken: string }).csrfToken;
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${this.origin}${url}`, { method, headers, cache: "no-store", redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair!.indexOf("=");
      if (at > 0) this.cookies.set(pair!.slice(0, at).trim(), pair!.slice(at + 1).trim());
    }
    const text = await response.text();
    let parsed: Json = {};
    try { parsed = text ? (JSON.parse(text) as Json) : {}; } catch { parsed = { raw: text.slice(0, 200) }; }
    if (response.status < 200 || response.status > 299) {
      throw new Error(`${method} ${url} answered ${response.status} ${JSON.stringify(parsed).slice(0, 300)}`);
    }
    return parsed;
  }

  /** The browser's sign-in: ask for a code, read it from the fake inbox, verify. */
  async signIn(flow: "signin" | "signup"): Promise<void> {
    const before = (await sinkMessages(this.sinkOrigin, this.phone)).length;
    const started = await this.call("POST", "/v1/account-entry/start", { flow, phone: this.phone });
    let code: string | undefined;
    for (let tries = 0; tries < 40 && !code; tries += 1) {
      const all = await sinkMessages(this.sinkOrigin, this.phone);
      code = all.slice(before).map((record) => /(\d{6})\s*$/.exec(record.message.body ?? "")?.[1]).find(Boolean);
      if (!code) await sleep(500);
    }
    if (!code) throw new Error(`no sign-in code for ${this.name} reached the fake inbox`);
    await this.call("POST", "/v1/account-entry/verify", { challengeId: started.challengeId, code });
  }

  command(expected: number | string, payload: Json): Json {
    return { command_id: randomUUID(), tenant_context: this.ward, expected_version: Number(expected), payload };
  }
}

// ---------------------------------------------------------------- set-up reads (owner connection, read only)
async function freePhones(ownerUrl: string, count: number): Promise<string[]> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const used = new Set((await client.query<{ v: string }>(
      `SELECT value AS v FROM contact_point WHERE kind = 'phone'
       UNION SELECT phone_number FROM identity_user WHERE phone_number IS NOT NULL
       UNION SELECT phone FROM join_request`)).rows.map((row) => row.v));
    const free = Array.from({ length: 100 }, (_unused, i) => `+120255501${String(i).padStart(2, "0")}`).filter((p) => !used.has(p));
    if (free.length < 2) throw new NotAvailable(`only ${free.length} unused fictional numbers are left in this stack; start a fresh stack`);
    return free.slice(0, count);
  } finally { await client.end(); }
}

async function wardFacts(ownerUrl: string): Promise<{ wardId: string; timezone: string }> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const row = (await client.query<{ id: string; tz: string }>("SELECT tenant_id::text AS id, timezone AS tz FROM tenant WHERE name = $1",
      [SEED_DEFAULTS.wardName])).rows[0];
    if (!row) throw new Error(`the sample ward "${SEED_DEFAULTS.wardName}" is not in this stack; run pnpm local:start first`);
    return { wardId: row.id, timezone: row.tz };
  } finally { await client.end(); }
}

async function ownerRows<T extends Json>(ownerUrl: string, sql: string, params: unknown[]): Promise<T[]> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try { return (await client.query<T>(sql, params)).rows; } finally { await client.end(); }
}

/** What the database holds for one person's ride text about one Sunday: the notice row the publish
 * step wrote (none when it withheld one) and the text's delivery state (held_quiet, provider_accepted...). */
interface StoredNotice { notice: boolean; state: string | null; dueAt: string | null }
async function storedNotice(ownerUrl: string, wardId: string, occurrenceId: string, personId: string): Promise<StoredNotice> {
  const rows = await ownerRows<{ state: string | null; due_at: string | null }>(ownerUrl,
    `SELECT i.state, i.due_at::text AS due_at FROM dispatch_publication_notice n
     LEFT JOIN message_intent i ON i.tenant_id = n.tenant_id AND i.source_outbox_id = n.outbox_id
     WHERE n.tenant_id = $1::uuid AND n.occurrence_id = $2::uuid AND n.recipient_person_id = $3::uuid`, [wardId, occurrenceId, personId]);
  return rows[0] ? { notice: true, state: rows[0].state, dueAt: rows[0].due_at } : { notice: false, state: null, dueAt: null };
}
/** Waits until the worker has handled the text: sent (provider_accepted/delivered) or held for quiet hours. */
async function settledNotice(ownerUrl: string, wardId: string, occurrenceId: string, personId: string): Promise<StoredNotice> {
  for (let tries = 0; tries < 90; tries += 1) {
    const found = await storedNotice(ownerUrl, wardId, occurrenceId, personId);
    if (found.state && !["pending", "submitting", "claimed"].includes(found.state)) return found;
    await sleep(1000);
  }
  throw new Error("the worker did not send or hold the ride text within 90 seconds (is the worker running?)");
}
function localTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(iso));
}
async function riderAssigned(ownerUrl: string, wardId: string, occurrenceId: string, requestId: string): Promise<boolean> {
  return (await ownerRows(ownerUrl, `SELECT 1 FROM dispatch_assignment_leg WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid
    AND request_id = $3::uuid AND active`, [wardId, occurrenceId, requestId])).length > 0;
}

function wardToday(timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

// ---------------------------------------------------------------- the story
async function main(argv: readonly string[]): Promise<void> {
  const stack = argv[0] ?? "seats-local";
  if (argv.length > 1 || stack.startsWith("--")) throw new Error("usage: pnpm local:walkthrough [stack]");
  if (existsSync(path.join(here, "..", "ward.local.json"))) {
    throw new NotAvailable("this computer has infra/local/ward.local.json (your real ward); the walkthrough only uses the fictional sample ward, so it will not add pretend people to yours");
  }
  const target = stackTarget(stack);
  const stackEnv = parseEnv(readFileSync(path.join(here, "..", "environments", `${stack}.env`), "utf8"));
  // Decided from the stack's own generated env file only; the owner's .env.local is never opened.
  for (const [name, mock] of [["SMS_PROVIDER", "sink"], ["OTP_PROVIDER", "local"]] as const) {
    const value = name === "OTP_PROVIDER" ? (target.otpProvider ?? stackEnv[name]) : stackEnv[name];
    if (value && value !== mock) throw new NotAvailable(`${name} is set to a real provider; the walkthrough runs only with pretend texts and codes`);
  }
  const sample = await wardFacts(target.ownerUrl);
  const origin = target.webOrigin, sink = target.sinkOrigin;
  say(`Seats walkthrough on stack ${stack}: web ${origin}, fake inbox ${sink}/messages`);
  say("Everything below is pretend: fictional people, numbers +1 202 555 01xx, texts that only reach the fake inbox.");

  const tag = randomBytes(2).toString("hex");
  // Letters only: the driver's ride text refuses a first name with a digit in it (recipient-effects.ts).
  const nameTag = tag.replace(/\d/g, (d) => "ghijklmnop"[Number(d)]!);
  const [newPhone, driverPhone, spareLeaderPhone] = await freePhones(target.ownerUrl, 3);

  // Two Sundays nobody has touched yet, inside the local stack's 30-day window. The local stack
  // publishes a Sunday only when it holds exactly one ride request and one offer
  // (local-compose-publication-facts.ts), and only while the ride ends within 30 days of the
  // driver's offer (migration 0055), so each run needs two fresh Sundays in the next four weeks.
  const openSundays = async (person: Person, wardId: string, timezone: string) => {
    const today = wardToday(timezone);
    const until = new Date(Date.parse(`${today}T00:00:00Z`) + 28 * 86_400_000).toISOString().slice(0, 10);
    const listed = await person.call("GET", `/v1/demand/occurrences?from=${today}&to=${until}`);
    const used = new Set((await ownerRows<{ id: string }>(target.ownerUrl,
      `SELECT occurrence_id::text AS id FROM dispatch_plan WHERE tenant_id = $1::uuid
       UNION SELECT occurrence_id::text FROM ride_request WHERE tenant_id = $1::uuid
       UNION SELECT occurrence_id::text FROM supply_offer WHERE tenant_id = $1::uuid`, [wardId])).map((row) => row.id));
    return ((listed.value ?? []) as Array<{ occurrenceId: string; localDate: string; kind: string }>)
      .filter((o) => o.kind === "sunday" && o.localDate > today && !used.has(o.occurrenceId))
      .sort((a, b) => a.localDate.localeCompare(b.localDate));
  };

  // ---- 1
  step("1", "A new member joins with the ward code and the leader approves");
  let wardId = sample.wardId, wardName = SEED_DEFAULTS.wardName;
  const timezone = sample.timezone;
  let leader = new Person(`${SEED_DEFAULTS.leaderName} (leader)`, SEED_DEFAULTS.leaderPhone, origin, wardId, sink);
  await leader.signIn("signin");
  let open = await openSundays(leader, wardId, timezone);
  if (open.length < 2) {
    // Earlier runs used this ward's Sundays for the next four weeks: make a fresh fictional ward instead.
    if (!spareLeaderPhone) throw new NotAvailable("the fictional numbers +1 202 555 0100 to 0199 are used up in this stack; start a fresh stack");
    wardName = `Walkthrough Ward ${nameTag}`;
    const seeded = await seedWard(target.ownerUrl, { ...SEED_DEFAULTS, wardName, timezone, leaderName: "Lena", leaderPhone: spareLeaderPhone },
      { OTP_PROVIDER: target.otpProvider }, SAMPLE_MEETINGHOUSE);
    wardId = seeded.wardId;
    leader = new Person("Lena (leader)", seeded.leaderPhone, origin, wardId, sink);
    say(`  Earlier walkthroughs used the sample ward's Sundays for the next four weeks, so this run made a fresh`);
    say(`  fictional ward, ${wardName}, with its own leader Lena (${seeded.leaderPhone}).`);
    await leader.signIn("signin");
    open = await openSundays(leader, wardId, timezone);
    if (open.length < 2) throw new NotAvailable("a fresh ward has fewer than two Sundays in the next four weeks");
  }
  const [sundayA, sundayB] = open as [typeof open[0], typeof open[0]];
  const rider = new Person(`Rosa-${nameTag}`, newPhone!, origin, wardId, sink);
  const driver = new Person(`Dan-${nameTag}`, driverPhone!, origin, wardId, sink);
  const joinCode = `WALK${tag.toUpperCase()}${randomBytes(2).toString("hex").toUpperCase()}`;
  await leader.call("PUT", "/v1/join-code", { code: joinCode });
  say(`  The leader of ${wardName} signed in (code read from the fake inbox) and set the ward code ${joinCode}.`);
  const policies = ((await leader.call("GET", "/v1/ride-policies")).value ?? []) as Array<{ digest: string; accepted: boolean; title?: string }>;
  for (const policy of policies.filter((p) => !p.accepted)) await leader.call("POST", "/v1/ride-policies", { digest: policy.digest });
  say(`  The leader's ride policies are accepted (${policies.length} in all), so a plan can be published.`);
  for (const [person, roles] of [[rider, { rider: true, driver: false }], [driver, { rider: false, driver: true }]] as const) {
    await person.signIn("signup");
    await person.call("POST", "/v1/join-requests", { code: joinCode, givenName: person.name, birthDate: "1985-03-14", phone: person.phone });
    const pending = ((await leader.call("GET", "/v1/join-requests")).value ?? []) as Array<{ requestId: string; givenName: string }>;
    const mine = pending.find((request) => request.givenName === person.name);
    if (!mine) throw new Error(`${person.name}'s join request is not in the leader's list`);
    await leader.call("POST", `/v1/join-requests/${mine.requestId}/decision`, { approve: true });
    await person.call("POST", "/v1/account-entry/accept-join", { roles });
    person.personId = String(((await person.call("GET", "/v1/me")).value as Json).personId);
    say(`  ${person.name} (${person.phone}) asked to join with the code; the leader approved; ${person.name} is now a member (${roles.rider ? "rider" : "driver"}).`);
  }

  // ---- 2
  step("2", "A driver offers a ride, a rider asks for one, and the leader publishes the plan");
  for (const person of [rider, driver]) {
    await person.call("PUT", `/v1/people/${person.personId}/languages`, { messageLanguage: "en", spoken: [] });
    await person.call("POST", "/v1/consent/web");
    const facts = (await person.call("GET", `/v1/people/${person.personId}/facts`)).value as Json;
    await person.call("PATCH", `/v1/people/${person.personId}/facts`,
      { expectedRevision: facts.revision, patch: { birthDate: "1985-03-14", sex: "female", carSeatNeed: "none" } });
  }
  say(`  ${rider.name} and ${driver.name} chose English texts, agreed to texts from Seats, and saved their traveler facts.`);
  const requests = new Map<string, string>();
  for (const sunday of [sundayA, sundayB]) {
    const made = await rider.call("POST", "/v1/demand/requests", rider.command(0, { occurrence_id: sunday.occurrenceId, rider_ids: [rider.personId],
      outbound: "required", return: "declined", pickup: { source: "entered", address_line: `${10 + Number.parseInt(tag, 16) % 80} Fictional Lane` } }));
    const already = ((made.legs ?? []) as Array<{ intent: string; state: string | null }>)
      .filter((leg) => leg.intent === "required").every((leg) => leg.state === "confirmed");
    if (!already) await rider.call("POST", `/v1/demand/requests/${made.requestId}/confirm`, rider.command(1, { request_id: made.requestId }));
    requests.set(sunday.occurrenceId, String(made.requestId));
    say(`  ${rider.name} asked for a ride to church on Sunday ${sunday.localDate} (${already ? "close to the day, so asking counts as confirming" : "and confirmed it"}).`);
  }
  const offer = async (sunday: typeof sundayA) => {
    let self = await driver.call("GET", `/v1/supply/self?occurrenceId=${sunday.occurrenceId}`);
    let vehicle = self.vehicle as { vehicleId: string } | null;
    if (!vehicle && self.canDeclareFirstVehicle !== true && typeof self.driverFactRevision === "number") {
      // The driver form first asks "Are you currently a full-time missionary?"; the walkthrough answers no.
      await driver.call("PATCH", "/v1/account-entry/driver-facts", { expectedRevision: self.driverFactRevision, fullTimeMissionary: false });
      self = await driver.call("GET", `/v1/supply/self?occurrenceId=${sunday.occurrenceId}`);
      say(`  ${driver.name} answered the driver question (not a full-time missionary).`);
    }
    if (!vehicle) {
      await driver.call("POST", "/v1/supply/first-vehicle", driver.command(Number(self.tenantVersion), { occurrence_id: sunday.occurrenceId,
        label: `Blue van ${tag}`, seat_count: 5, restraint_positions: 0, tier: "every_week", volunteering: "driving",
        license_attested: true, message_language: "en", create_own_household_if_missing: true }));
      self = await driver.call("GET", `/v1/supply/self?occurrenceId=${sunday.occurrenceId}`);
      vehicle = self.vehicle as { vehicleId: string };
      say(`  ${driver.name} declared a vehicle (Blue van ${tag}, 5 seats).`);
    }
    await driver.call("POST", "/v1/supply/offers", driver.command(Number(self.tenantVersion), { occurrence_id: sunday.occurrenceId,
      vehicle_id: vehicle.vehicleId, legs: ["outbound"], ride_alongs: { outbound: { confirmed: true, person_ids: [] } },
      start_point: "10 Fictional Garage", earliest_leave: "08:00", show_phone_on_day: false }));
    say(`  ${driver.name} offered to drive to church on Sunday ${sunday.localDate}.`);
  };
  const publish = async (sunday: typeof sundayA) => {
    const attempt = async () => {
      const board = await leader.call("GET", `/v1/dispatch/occurrences/${sunday.occurrenceId}`);
      const prepared = await leader.call("POST", `/v1/dispatch/occurrences/${sunday.occurrenceId}/prepare`,
        leader.command(String(board.tenantVersion), { mode: "weekly_automatic" }));
      const expected = prepared.expected as Json;
      const done = await leader.call("POST", `/v1/dispatch/occurrences/${sunday.occurrenceId}/publish`,
        leader.command(String(expected.tenant), { mode: "weekly_automatic", proposalId: prepared.proposalId, expected }));
      return { prepared, done };
    };
    let result;
    try {
      result = await attempt();
    } catch (error) {
      // A freshly started API can refuse its very first publish (409 temporarily_unavailable) while
      // it warms up; the same request succeeds moments later. Retry once, and say so.
      if (!(error instanceof Error && /publish answered 409 \{"family":"temporarily_unavailable"\}/.test(error.message))) throw error;
      say("  (The app refused the first publish as temporarily unavailable, as a freshly started stack sometimes does; trying once more.)");
      await sleep(3000);
      result = await attempt();
    }
    if (result.done.family !== "committed") throw new Error(`publishing Sunday ${sunday.localDate} answered ${String(result.done.family)}`);
    say(`  The leader prepared the plan for Sunday ${sunday.localDate} (${String(result.prepared.coveredLegs)} ride covered, ${String(result.prepared.unmetLegs)} left for leaders) and published it.`);
  };
  await offer(sundayA);
  await publish(sundayA);

  // ---- 3
  step("3", "The ride texts land in the fake inbox");
  if (!(await riderAssigned(target.ownerUrl, wardId, sundayA.occurrenceId, requests.get(sundayA.occurrenceId)!))) {
    throw new Error(`the published plan for Sunday ${sundayA.localDate} does not assign ${rider.name}'s ride`);
  }
  say(`  The published plan puts ${rider.name} in ${driver.name}'s car for Sunday ${sundayA.localDate}.`);
  const showText = async (person: Person, sunday: typeof sundayA) => {
    const stored = await settledNotice(target.ownerUrl, wardId, sunday.occurrenceId, person.personId);
    if (stored.state === "held_quiet") {
      say(`  To ${person.name}: held for quiet hours (21:00 to 07:30 ward time); Seats will send it at ${localTime(stored.dueAt!, timezone)}. Stored state: held_quiet.`);
      return;
    }
    const texts = await notices(sink, person.phone);
    const latest = texts.at(-1);
    if (!latest) throw new Error(`${person.name}'s text is stored as ${String(stored.state)} but is not in the fake inbox`);
    say(`  To ${person.name} (${person.phone}), in the fake inbox: "${latest.message.body}" (stored state: ${String(stored.state)})`);
  };
  await showText(rider, sundayA);
  await showText(driver, sundayA);

  // ---- 4
  step("4", `${rider.name} replies STOP; a later text to them is withheld`);
  say("  Replies reach Seats through Twilio's signed webhook, POST /v1/sms/twilio/inbound. The running app keeps that");
  say("  address switched off here (no Twilio setting reaches the all-in-one stack), so the walkthrough runs the same");
  say("  route inside this program, on this computer only, with a pretend Twilio token, against this stack's database.");
  const fakeToken = "0".repeat(32);
  const publicUrl = "https://walkthrough.invalid";
  const pool = new pg.Pool({ connectionString: stackEnv.APP_DATABASE_URL, max: 2 });
  const hooks = Fastify();
  registerTwilioWebhookRoutes(hooks, { pool, config: { authToken: fakeToken, publicUrl } });
  try {
    await hooks.ready();
    const reply = async (text: string) => {
      const fields = { From: rider.phone, To: "+12025550199", Body: text, MessageSid: `SM${randomBytes(16).toString("hex")}` };
      const response = await hooks.inject({ method: "POST", url: TWILIO_INBOUND_PATH, payload: new URLSearchParams(fields).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": twilio.getExpectedTwilioSignature(fakeToken, `${publicUrl}${TWILIO_INBOUND_PATH}`, fields) } });
      if (response.statusCode !== 200) throw new Error(`the reply webhook answered ${response.statusCode}`);
      return /<Message>([\s\S]*)<\/Message>/.exec(response.body)?.[1] ?? null;
    };
    const answer = await reply("STOP");
    say(`  ${rider.name} texted "STOP". Seats answered ${answer ? `"${answer}"` : "nothing itself (the phone carrier sends the STOP confirmation)"}.`);
    const consent = ((await rider.call("GET", "/v1/consent/mine")).value ?? []) as Array<{ phone: string; state: string }>;
    const state = consent.find((row) => row.phone === rider.phone)?.state ?? "none";
    if (state !== "stopped") throw new Error(`${rider.name}'s texts are "${state}" after STOP, not stopped`);
    say(`  ${rider.name}'s own record in the app now says: texts ${state}.`);

    await offer(sundayB);
    await publish(sundayB);
    if (!(await riderAssigned(target.ownerUrl, wardId, sundayB.occurrenceId, requests.get(sundayB.occurrenceId)!))) {
      throw new Error(`the published plan for Sunday ${sundayB.localDate} does not assign ${rider.name}'s ride`);
    }
    say(`  The plan for Sunday ${sundayB.localDate} again puts ${rider.name} in ${driver.name}'s car.`);
    await showText(driver, sundayB);
    const withheld = await storedNotice(target.ownerUrl, wardId, sundayB.occurrenceId, rider.personId);
    if (withheld.notice) throw new Error(`a text to ${rider.name} about Sunday ${sundayB.localDate} was created after STOP (state ${String(withheld.state)})`);
    say(`  To ${rider.name}: no text. The ride is assigned, but because ${rider.name} opted out, publishing created no text for them`);
    say(`  (stored: no notice for ${rider.name} on Sunday ${sundayB.localDate}, while ${driver.name}'s exists; texts stopped by STOP).`);
    const roster = ((await leader.call("GET", `/v1/consent/roster?ids=${rider.personId}`)).value ?? []) as Array<{ status: string }>;
    say(`  The leader's roster shows ${rider.name}: ${roster[0]?.status ?? "unknown"}.`);

    // ---- 5
    step("5", "HELP gets the help reply");
    const help = await reply("HELP");
    if (!help) throw new Error("HELP got no reply");
    say(`  ${rider.name} texted "HELP". Seats answered: "${help}"`);
  } finally {
    await hooks.close();
    await pool.end();
  }
  say();
  say("Walkthrough finished. Nothing real was sent. The people it made stay in this stack as fictional members.");
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    if (error instanceof NotAvailable) {
      process.stdout.write(`\nNot available yet: ${error.message}\n`);
      process.exit(3);
    }
    process.stderr.write(`local:walkthrough: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  });
}
