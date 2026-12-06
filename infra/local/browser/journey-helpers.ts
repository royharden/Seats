// Shared steps for browser journeys on a running stack with a fresh database. Every step goes
// through the web UI the way a person would; the database is only read back. One-time codes are
// read from the stack's mock sink. signup-request.spec.ts carries its own copy of these steps (it
// was reviewed as one file); new journeys import from here.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { expect as baseExpect, type Browser, type BrowserContext, type Page, type Response } from "@playwright/test";

// The NUC is shared and often short of memory: the API process can stall for several seconds.
// Waits are generous; what is asserted is unchanged.
export const expect = baseExpect.configure({ timeout: 30_000 });
export const SLOW = { actionTimeout: 30_000, navigationTimeout: 30_000 } as const;

export const PLAN_WAIT = 240_000;
type PlanCommand = "prepare" | "publish";

async function planResponse(page: Page, button: ReturnType<Page["getByRole"]>, command: PlanCommand): Promise<Response> {
  const answered = page.waitForResponse((response) => response.request().method() === "POST"
    && new URL(response.url()).pathname.endsWith(`/${command}`), { timeout: PLAN_WAIT });
  await button.click({ timeout: PLAN_WAIT });
  return answered;
}

export async function planCommand(page: Page, button: ReturnType<Page["getByRole"]>, command: PlanCommand): Promise<number> {
  return (await planResponse(page, button, command)).status();
}

const planFailures = new Set(["forbidden", "invalid_request", "version_conflict", "idempotency_conflict",
  "cutoff_closed", "time_unverified", "pairing_unavailable", "temporarily_unavailable", "transaction_uncertain"]);

export async function expectPlanCommand(page: Page, button: ReturnType<Page["getByRole"]>, command: PlanCommand): Promise<Response> {
  const response = await planResponse(page, button, command);
  if (response.status() !== 200) {
    const result = await response.json().catch(() => null);
    const family = planFailures.has(result?.family) ? result.family : "unrecognized";
    throw new Error(`${command} returned HTTP ${response.status()} (${family})`);
  }
  return response;
}

/** Replay exactly the browser's publication command under the same leader's current session. */
export async function publishAndReplay(page: Page, button: ReturnType<Page["getByRole"]>, wardId: string): Promise<void> {
  const response = await expectPlanCommand(page, button, "publish");
  const first = await response.json();
  expect(first.family).toBe("committed");
  const request = response.request();
  const replay = await page.evaluate(async ({ward, path, body}) => {
    const headers = { "x-seats-ward": ward };
    const csrf = await (await fetch("/v1/auth/csrf", {headers, cache:"no-store"})).json();
    const response = await fetch(path, {method:"POST", headers:{...headers, "content-type":"application/json",
      "x-seats-csrf":csrf.csrfToken}, body:JSON.stringify(body)});
    const result = await response.json();
    return {status:response.status, family:result.family, planId:result.planId};
  }, {ward:wardId, path:new URL(request.url()).pathname, body:request.postDataJSON()});
  expect(replay).toEqual({status:200, family:"already_applied", planId:first.planId});
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const stack = process.env.SEATS_STACK ?? "seats-d01";
const envText = readFileSync(/[\\/]|\.env$/.test(stack) ? path.resolve(stack) : path.join(here, "..", "environments", `${stack}.env`), "utf8");
const envValue = (key: string) => {
  const value = new RegExp(`^${key}=(.*)$`, "m").exec(envText)?.[1];
  if (!value) throw new Error(`missing ${key} in the stack env file`);
  return value.trim();
};
const stackName = envValue("COMPOSE_PROJECT_NAME");
const ownerUrl = envValue("DATABASE_URL");
const sinkUrl = `http://127.0.0.1:${envValue("SINK_PORT")}/messages`;

export interface SeededWard { wardId: string; wardName: string; leaderPersonId: string; leaderPhone: string; invitationUrl: string }
export interface Seat { context: BrowserContext; page: Page }
export interface Person { name: string; birthDate: string; phone: string }

/** The one documented seed command (infra/local/src/seed-ward.ts), run as a person would run it. */
export function seedWard(args: Record<string, string>): SeededWard {
  const flags = Object.entries(args).flatMap(([key, value]) => [`--${key}`, value]);
  const out = execFileSync(process.execPath, ["--import", "tsx", "infra/local/src/seed-ward.ts", stackName, ...flags], { cwd: root, encoding: "utf8" });
  return JSON.parse(out.trim().split(/\r?\n/).at(-1) ?? "") as SeededWard;
}

/** The documented ward-outline import command (infra/local/src/import-boundary.ts), run as an operator would. */
export function importBoundary(file: string, wardName: string): Record<string, unknown> {
  const out = execFileSync(process.execPath, ["--import", "tsx", "infra/local/src/import-boundary.ts", stackName, file, "--ward-name", wardName], { cwd: root, encoding: "utf8" });
  return JSON.parse(out.trim().split(/\r?\n/).at(-1) ?? "") as Record<string, unknown>;
}

/** Read-only owner query for checking what the UI stored. Anything but SELECT throws. */
export async function rows<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  if (!/^\s*SELECT\b/i.test(sql)) throw new Error("a journey only reads the database");
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try { return (await client.query(sql, params)).rows as T[]; } finally { await client.end(); }
}
export const count = async (sql: string, params: unknown[]) => Number((await rows<{ n: string }>(sql, params))[0]?.n);

export interface SinkRecord { delivery: string; message: { to?: string; purpose?: string; delivery?: string; body?: string } }
export async function sinkMessages(phone: string): Promise<SinkRecord[]> {
  const body = (await (await fetch(sinkUrl)).json()) as { messages: SinkRecord[] };
  return body.messages.filter((record) => record.message.to === phone);
}

/** Types the phone, asks for a code, reads the new mock text for that number from the sink, enters it. */
export async function phoneCode(page: Page, phone: string): Promise<void> {
  const before = (await sinkMessages(phone)).length;
  await page.getByLabel("Phone number", { exact: true }).fill(phone);
  await page.getByRole("button", { name: "Request phone code" }).click();
  await expect(page.getByLabel("Phone code", { exact: true })).toBeVisible();
  let code = "";
  await expect.poll(async () => {
    const mine = await sinkMessages(phone);
    const latest = mine.length > before ? mine.at(-1) : undefined;
    if (!latest) return "";
    expect(latest.delivery).toBe("mock");
    expect(latest.message.purpose).toBe("account-entry");
    code = /(\d{6})\s*$/.exec(latest.message.body ?? "")?.[1] ?? "";
    return code;
  }, { message: `a mock one-time code for ${phone} reaches the sink`, timeout: 30_000 }).toMatch(/^\d{6}$/);
  await page.getByLabel("Phone code", { exact: true }).fill(code);
  await page.getByRole("button", { name: "Verify phone code" }).click();
}

export async function open(browser: Browser, url: string): Promise<Seat> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  await expect(page.getByRole("heading", { level: 1, name: "Seats", exact: true })).toBeVisible();
  return { context, page };
}

/** An existing member (the seeded leader) signs in with a phone code. */
export async function signIn(browser: Browser, url: string, phone: string): Promise<Seat> {
  const seat = await open(browser, url);
  await seat.page.getByRole("button", { name: "Sign in to an existing account" }).click();
  await phoneCode(seat.page, phone);
  await expect(seat.page.getByRole("button", { name: "Sign out" })).toBeVisible();
  return seat;
}

export async function setJoinCode(leader: Page, joinCode: string): Promise<void> {
  await leader.getByRole("button", { name: "Join requests", exact: true }).click();
  await leader.getByLabel("New community join code").fill(joinCode);
  await leader.getByRole("button", { name: "Set join code" }).click();
  await expect(leader.getByText("Join code set.")).toBeVisible();
}

/** A first-time person: phone code, then the join form with the ward's code. Ends waiting for approval. */
export async function signUp(browser: Browser, url: string, person: Person, joinCode: string): Promise<Seat> {
  const seat = await open(browser, url);
  const page = seat.page;
  await page.getByRole("button", { name: "Sign up", exact: true }).click();
  await phoneCode(page, person.phone);
  await expect(page.getByText("Phone sign-in does not grant community membership")).toBeVisible();
  await page.getByLabel("Community join code").fill(joinCode);
  await page.getByLabel("Given name").fill(person.name);
  await page.getByLabel("Birth date").fill(person.birthDate);
  await page.getByLabel("Phone number for this request").fill(person.phone);
  await page.getByRole("button", { name: "Request approval" }).click();
  await expect(page.getByText("Waiting for approval").first()).toBeVisible();
  return seat;
}

/** The leader approves one waiting person on the Join requests screen (already open). */
export async function approve(leader: Page, name: string): Promise<void> {
  await leader.getByRole("button", { name: "Check join requests" }).click();
  await leader.getByRole("button", { name: `Approve ${name}` }).click();
  await expect(leader.getByText(`Approved ${name}.`)).toBeVisible();
}

export async function acceptMembership(page: Page, role: "Rider" | "Driver"): Promise<void> {
  await page.getByRole("button", { name: "Check approval" }).click();
  await expect(page.getByText("Approved. Sign in with the number you gave to finish joining.")).toBeVisible();
  await page.getByLabel(role, { exact: true }).check();
  await page.getByRole("button", { name: "Accept community membership" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

/** After a reload nothing private is restored; the person asks again and the server answers from the session. */
export async function reloadAndRecheck(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await page.getByRole("button", { name: "Recheck community access" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

/** Today and the next Sunday after today (never today itself) on the ward's own calendar. */
export function wardDates(timeZone: string): { today: string; nextSunday: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const today = new Date(Date.UTC(get("year"), get("month") - 1, get("day")));
  const ahead = (7 - today.getUTCDay()) % 7 || 7;
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  return { today: iso(today), nextSunday: iso(new Date(today.getTime() + ahead * 86_400_000)) };
}

/** Picks the one ride date on `to` in the member's date picker and returns its occurrence id. */
export async function chooseRideDate(page: Page, from: string, to: string): Promise<string> {
  await page.getByLabel("From", { exact: true }).fill(from);
  await page.getByLabel("Through", { exact: true }).fill(to);
  await page.getByRole("button", { name: "Check ride dates" }).click();
  const picker = page.getByRole("combobox", { name: "Ride date", exact: true });
  const option = picker.locator("option", { hasText: to });
  await expect(option).toHaveCount(1);
  const occurrenceId = (await option.getAttribute("value")) ?? "";
  expect(occurrenceId).toMatch(/^[0-9a-f-]{36}$/);
  await picker.selectOption(occurrenceId);
  return occurrenceId;
}

/** The rider (date already chosen) saves a request for both legs and returns its id.
 * `formOpen`: the request form is already on screen, so the activity button is not pressed. */
export async function saveRideFacts(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Your traveler facts" }).click();
  await page.getByLabel("Sex for ride rules").selectOption("female");
  await page.getByLabel("Car seat need").selectOption("none");
  await page.getByRole("button", { name: "Save traveler facts" }).click();
  await expect(page.getByText("Traveler facts saved.", { exact: false })).toBeVisible();
}

export async function requestBothLegs(page: Page, pickup: string, formOpen = false): Promise<string> {
  if (!formOpen) await page.getByRole("button", { name: "Request or check a ride" }).click();
  await page.getByLabel("Pickup address").fill(pickup);
  const sent = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/v1/demand/requests");
  await page.getByRole("button", { name: "Save request" }).click();
  const committed = (await (await (await sent).response())!.json()) as { family: string; requestId: string };
  expect(committed.family).toBe("committed");
  await expectLegWords(page, "requested", "requested");
  return committed.requestId;
}

export async function expectLegWords(page: Page, outbound: string, back: string): Promise<void> {
  const status = page.getByRole("region", { name: "Your ride status" });
  await expect(status.getByRole("region", { name: "Outbound status" }).getByText(outbound, { exact: true })).toBeVisible();
  await expect(status.getByRole("region", { name: "Return status" }).getByText(back, { exact: true })).toBeVisible();
}

/** A real zone where the local hour is now between 09:00 and 18:59, so no notice is held for quiet hours. */
export function daytimeZone(): string {
  const zones = ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "Pacific/Honolulu",
    "Pacific/Auckland", "Asia/Tokyo", "Asia/Kolkata", "Europe/Berlin", "Europe/London", "America/Sao_Paulo"];
  const hour = (timeZone: string) => Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  const zone = zones.find((candidate) => hour(candidate) >= 9 && hour(candidate) < 19);
  if (!zone) throw new Error("no daytime zone in the list");
  return zone;
}

/** The notices (not one-time codes) the sink holds for one number. */
export async function notices(phone: string) {
  return (await sinkMessages(phone)).filter((record) => !/^MOCK OTP/.test(record.message.body ?? ""));
}

/** The member agrees to texts on the Text messages screen. */
export async function agreeToTexts(seat: Seat, wardId: string): Promise<void> {
  // This local edition exposes the member's existing language endpoint without a rider language picker.
  const preference = await seat.page.evaluate(async ward => {
    const headers = { "x-seats-ward": ward };
    const me = await fetch("/v1/me", {headers});
    if (!me.ok) throw new Error("Could not load the current member");
    const {value: {personId}} = await me.json();
    const csrf = await fetch("/v1/auth/csrf", {headers});
    if (!csrf.ok) throw new Error("Could not authorize the preference");
    const path = `/v1/people/${encodeURIComponent(personId)}/languages`;
    const saved = await fetch(path, {method: "PUT", headers: {...headers, "content-type": "application/json",
      "x-seats-csrf": (await csrf.json()).csrfToken}, body: JSON.stringify({messageLanguage: "en", spoken: []})});
    if (!saved.ok) throw new Error("Could not save the member's message language");
    const read = await fetch(path, {headers, cache: "no-store"});
    return (await read.json()).value.messageLanguage;
  }, wardId);
  expect(preference).toBe("en");
  await seat.page.getByRole("button", { name: "Text messages", exact: true }).click();
  await seat.page.getByRole("button", { name: "Agree to texts from Seats" }).click();
  await expect(seat.page.getByText("Texts from Seats are on for your number.")).toBeVisible();
}

export async function confirmRequestedRide(page: Page, ward: string, request: string): Promise<void> {
  const states = () => rows<{state:string}>("SELECT state FROM request_leg WHERE tenant_id=$1 AND request_id=$2 AND intent='required'", [ward,request]);
  const before = await states();
  expect(before.length).toBeGreaterThan(0);
  // A request placed inside the confirmation window already counts as the rider's YES.
  if (before.every(leg => leg.state === "confirmed")) return;
  await page.getByRole("button", { name: "Confirm I need my requested ride" }).click();
  await expect(page.getByText("You confirmed your ride.", {exact:true})).toBeVisible();
  expect((await states()).every(leg => leg.state === "confirmed")).toBe(true);
}
