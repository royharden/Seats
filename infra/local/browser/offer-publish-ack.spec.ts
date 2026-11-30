import { confirmRequestedRide, saveRideFacts } from "./journey-helpers.ts";
// RD-3 journey on a running stack with a fresh database: a driver declares a vehicle and offers the
// outbound leg only, the leader publishes from the publication board, the rider gets an outbound
// ride and an honest "no return yet", and the driver acknowledges.
//
// The starting state (leader, approved rider with a two-leg Sunday request, approved driver) is
// reached through the web UI with RD-2's steps (signup-request.spec.ts). Nothing is written through
// SQL: the database connection here only reads rows back. One-time codes come from the mock sink.
//
// Each viewport project uses its own ward and people, because both run against one database.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { expect as baseExpect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

// The NUC is shared: a cold API answered its first request in 35 s and later ones in up to 12 s on
// 28 Nov 2026, so UI waits get 30 s (as in journey-helpers.ts).
// Prepare and publish re-check every stored fact in one transaction; on a loaded NUC that took up
// to 100 s (28 Nov 2026), so those two clicks wait for their own response instead.
const expect = baseExpect.configure({ timeout: 30_000 });
const PLAN_WAIT = 240_000;
async function planCommand(page: Page, button: ReturnType<Page["getByRole"]>, command: "prepare" | "publish"): Promise<number> {
  const answered = page.waitForResponse((response) => response.request().method() === "POST"
    && new URL(response.url()).pathname.endsWith(`/${command}`), { timeout: PLAN_WAIT });
  await button.click({ timeout: PLAN_WAIT });
  return (await answered).status();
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

interface SeededWard { wardId: string; wardName: string; leaderPersonId: string; leaderPhone: string; invitationUrl: string }
function seedWard(args: Record<string, string>): SeededWard {
  const flags = Object.entries(args).flatMap(([key, value]) => [`--${key}`, value]);
  const out = execFileSync(process.execPath, ["--import", "tsx", "infra/local/src/seed-ward.ts", stackName, ...flags], { cwd: root, encoding: "utf8" });
  return JSON.parse(out.trim().split(/\r?\n/).at(-1) ?? "") as SeededWard;
}

async function rows<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  if (!/^\s*SELECT\b/i.test(sql)) throw new Error("this journey only reads the database");
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try { return (await client.query(sql, params)).rows as T[]; } finally { await client.end(); }
}
const count = async (sql: string, params: unknown[]) => Number((await rows<{ n: string }>(sql, params))[0]?.n);

interface SinkRecord { delivery: string; message: { to?: string; purpose?: string; delivery?: string; body?: string } }
async function sinkMessages(phone: string): Promise<SinkRecord[]> {
  const body = (await (await fetch(sinkUrl)).json()) as { messages: SinkRecord[] };
  return body.messages.filter((record) => record.message.to === phone);
}

async function phoneCode(page: Page, phone: string): Promise<void> {
  const before = (await sinkMessages(phone)).length;
  await page.getByLabel("Phone number", { exact: true }).fill(phone);
  await page.getByRole("button", { name: "Request phone code" }).click();
  await expect(page.getByLabel("Phone code", { exact: true })).toBeVisible();
  let code = "";
  await expect.poll(async () => {
    const mine = await sinkMessages(phone);
    const latest = mine.length > before ? mine.at(-1) : undefined;
    code = latest ? /(\d{6})\s*$/.exec(latest.message.body ?? "")?.[1] ?? "" : "";
    return code;
  }, { message: `a mock one-time code for ${phone} reaches the sink`, timeout: 15_000 }).toMatch(/^\d{6}$/);
  await page.getByLabel("Phone code", { exact: true }).fill(code);
  await page.getByRole("button", { name: "Verify phone code" }).click();
}

async function open(browser: Browser, url: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  await expect(page.getByRole("heading", { level: 1, name: "Seats", exact: true })).toBeVisible();
  return { context, page };
}

async function signUp(page: Page, person: { name: string; birthDate: string; phone: string }, joinCode: string): Promise<void> {
  await page.getByRole("button", { name: "Sign up", exact: true }).click();
  await phoneCode(page, person.phone);
  await expect(page.getByText("Phone sign-in does not grant community membership")).toBeVisible();
  await page.getByLabel("Community join code").fill(joinCode);
  await page.getByLabel("Given name").fill(person.name);
  await page.getByLabel("Birth date").fill(person.birthDate);
  await page.getByLabel("Phone number for this request").fill(person.phone);
  await page.getByRole("button", { name: "Request approval" }).click();
  await expect(page.getByText("Waiting for approval").first()).toBeVisible();
}

async function acceptMembership(page: Page, role: "Rider" | "Driver"): Promise<void> {
  await page.getByRole("button", { name: "Check approval" }).click();
  await expect(page.getByText("Approved. Sign in with the number you gave to finish joining.")).toBeVisible();
  await page.getByLabel(role, { exact: true }).check();
  await page.getByRole("button", { name: "Accept community membership" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

/** After a reload nothing private is restored; the person asks again and the server answers from the session. */
/** The driver agrees to texts (publication needs a recorded text choice for the driver). */
async function agreeToTexts(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Text messages" }).click();
  await page.getByRole("button", { name: "Agree to texts from Seats" }).click();
  await expect(page.getByText("Texts are on.", { exact: false })).toBeVisible();
}

async function reloadAndRecheck(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await page.getByRole("button", { name: "Recheck community access" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

// Fictional people per viewport project and per run: a fresh database needs RD3_RUN unset; a rerun
// on a used database takes RD3_RUN=1..4 so ward names and phones (+1 202 555 0100-0199) do not repeat.
// Each run uses 20 numbers: the publish test slots 0-4 per project, the cancel test 10-14.
function people(project: string, offset: 0 | 10) {
  const n = project === "narrow-360" ? 1 : project === "desktop-wide" ? 2 : 3;
  const run = Number(process.env.RD3_RUN ?? "0");
  if (!Number.isInteger(run) || run < 0 || run > 4) throw new Error("RD3_RUN must be 0 to 4");
  const phone = (slot: number) => `+12025550${100 + ((run * 20 + (offset === 10 ? 50 : 0) + (n - 1) * 5 + slot) % 100)}`;
  return { n, run, phone, tag: `${run}${n}${offset ? "c" : ""}` };
}

function wardDates(timeZone: string): { today: string; nextSunday: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const today = new Date(Date.UTC(get("year"), get("month") - 1, get("day")));
  const ahead = (7 - today.getUTCDay()) % 7 || 7;
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  return { today: iso(today), nextSunday: iso(new Date(today.getTime() + ahead * 86_400_000)) };
}

async function chooseRideDate(page: Page, from: string, to: string): Promise<string> {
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

/** A rider's two-leg request for the chosen date, saved through the request form. */
async function requestBothLegs(page: Page, pickup: string): Promise<string> {
  await page.getByRole("button", { name: "Request or check a ride" }).click();
  await page.getByLabel("Pickup address").fill(pickup);
  await expect(page.getByLabel("Outbound ride needed")).toBeChecked();
  await expect(page.getByLabel("Return ride needed")).toBeChecked();
  const sent = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/v1/demand/requests");
  await page.getByRole("button", { name: "Save request" }).click();
  const committed = (await (await (await sent).response())!.json()) as { family: string; requestId: string };
  expect(committed.family).toBe("committed");
  return committed.requestId;
}

test("driver offers outbound only, leader publishes, rider has outbound and no return yet, driver acknowledges", async ({ browser }, testInfo) => {
  test.setTimeout(240_000);
  const { n, phone, tag } = people(testInfo.project.name, 0);
  const timezone = "America/New_York";
  const joinCode = `RIVER-${tag}-2026`;
  const rider = { name: "Rosa", birthDate: "1990-05-17", phone: phone(1) };
  const driver = { name: "Dan", birthDate: "1985-09-03", phone: phone(3) };
  // Seen on 21 Nov 2026 (runs 1 and 5): after the API has been idle, its first request takes 3 to 5 s
  // (new database connection), and the entry screen then stays on disabled buttons. That is a
  // known product weakness; this journey asks the API once first so it is not about that.
  await fetch(`http://127.0.0.1:${envValue("WEB_PORT")}/v1/auth/csrf`).catch(() => undefined);
  const ward = seedWard({ "ward-name": `Riverside Ward ${tag}`, timezone, "leader-name": "Lena", "leader-phone": phone(0) });
  // --- RD-2's steps: leader signs in and sets the join code; rider, second rider and driver sign up; leader approves.
  const leader = await open(browser, ward.invitationUrl);
  await leader.page.getByRole("button", { name: "Sign in to an existing account" }).click();
  await phoneCode(leader.page, ward.leaderPhone);
  await expect(leader.page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await leader.page.getByRole("button", { name: "Join requests", exact: true }).click();
  await leader.page.getByLabel("New community join code").fill(joinCode);
  await leader.page.getByRole("button", { name: "Set join code" }).click();
  await expect(leader.page.getByText("Join code set.")).toBeVisible();
  await leader.page.getByRole("button", { name: "Accept ride matching policy" }).click();
  await expect(leader.page.getByText("Ride matching policy accepted.")).toBeVisible();
  await leader.page.getByRole("button", { name: "Accept assignment contact policy" }).click();
  await expect(leader.page.getByText("Assignment contact policy accepted.")).toBeVisible();
  const riderSeat = await open(browser, ward.invitationUrl);
  await signUp(riderSeat.page, rider, joinCode);
  const driverSeat = await open(browser, ward.invitationUrl);
  await signUp(driverSeat.page, driver, joinCode);
  await leader.page.getByRole("button", { name: "Check join requests" }).click();
  for (const person of [rider, driver]) {
    await leader.page.getByRole("button", { name: `Approve ${person.name}` }).click();
    await expect(leader.page.getByText(`Approved ${person.name}.`)).toBeVisible();
  }
  await acceptMembership(riderSeat.page, "Rider");
  await acceptMembership(driverSeat.page, "Driver");
  await saveRideFacts(driverSeat.page);

  await saveRideFacts(riderSeat.page);
  const { today, nextSunday } = wardDates(timezone);
  const occurrenceId = await chooseRideDate(riderSeat.page, today, nextSunday);
  const requestId = await requestBothLegs(riderSeat.page, `${n}2 Fictional Lane`);
  await confirmRequestedRide(riderSeat.page, ward.wardId, requestId);

  // --- The driver agrees to texts, declares a vehicle and offers outbound only, declining return.
  const d = driverSeat.page;
  await agreeToTexts(d);
  expect(await chooseRideDate(d, today, nextSunday)).toBe(occurrenceId);
  await d.getByRole("button", { name: "Offer to drive" }).click();
  // The driver page asks one thing at a time: missionary status, then the first vehicle, then the offer.
  const status = d.getByRole("group", { name: "Are you currently a full-time missionary?" });
  const vehicle = d.getByRole("group", { name: "Declare your first vehicle" });
  const offer = d.getByRole("region", { name: "Offer a ride" });
  await expect(status.or(vehicle).first()).toBeVisible();
  if (await status.count()) {
    await status.getByLabel("No").check();
    await d.getByRole("button", { name: "Save driver status" }).click();
  }
  await expect(vehicle).toBeVisible();
  const language = d.getByLabel("Preferred message language");
  if (await language.count()) await language.selectOption("en");
  const household = d.getByLabel(/Create my household in this community/);
  if (await household.count()) await household.check();
  await d.getByLabel("Vehicle name").fill(`Blue wagon ${n}`);
  await d.getByLabel("Usable seats including the driver").fill("5");
  await d.getByLabel("Usable child-restraint positions").fill("0");
  await d.getByLabel("Volunteer preference").selectOption("every_week");
  await d.getByLabel("I have a current driver's license.").check();
  await d.getByLabel("I volunteer to drive.").check();
  await d.getByRole("button", { name: "Save vehicle" }).click();
  await expect(offer).toBeVisible();
  expect(await count("SELECT count(*) AS n FROM supply_vehicle WHERE tenant_id = $1", [ward.wardId]), "the declared vehicle is stored").toBe(1);
  await offer.getByRole("group", { name: "Offer outbound" }).getByLabel("Yes").check();
  await offer.getByRole("group", { name: "Offer return" }).getByLabel("No").check();
  await offer.getByLabel("Start point").fill(`${n}0 Fictional Garage`);
  await offer.getByLabel("Earliest leave (local time)").fill("08:00");
  await offer.getByLabel("I confirm this is the complete outbound ride-along list, including nobody if empty.").check();
  await offer.getByRole("button", { name: "Save offer" }).click();
  const saved = d.getByRole("region", { name: "Your saved offers" });
  await expect(saved.getByRole("heading", { name: "Saved availability offer" })).toBeVisible();
  await expect(saved.getByText("Return: Not offered.")).toBeVisible();

  // After reload the offer is there.
  await reloadAndRecheck(d);
  expect(await chooseRideDate(d, today, nextSunday)).toBe(occurrenceId);
  await d.getByRole("button", { name: "Offer to drive" }).click();
  await expect(saved.getByRole("heading", { name: "Saved availability offer" })).toBeVisible();
  await expect(saved.getByText("Outbound: You explicitly declared no ride-alongs.")).toBeVisible();
  await expect(saved.getByText("Return: Not offered.")).toBeVisible();
  expect(await rows(`SELECT l.leg FROM supply_offer o JOIN supply_offer_leg l ON l.tenant_id = o.tenant_id AND l.offer_id = o.offer_id
    WHERE o.tenant_id = $1 AND o.occurrence_id = $2`, [ward.wardId, occurrenceId])).toEqual([{ leg: "outbound" }]);

  // --- The leader publishes from the publication board.
  const l = leader.page;
  expect(await chooseRideDate(l, today, nextSunday)).toBe(occurrenceId);
  await l.getByRole("button", { name: "Leader coordination" }).click();
  const board = l.getByRole("region", { name: "Leader ride plan" });
  await expect(board.getByText("No published plan yet.", { exact: false }).first()).toBeVisible();
  expect(await planCommand(l, board.getByRole("button", { name: "Prepare validated plan" }), "prepare")).toBe(200);
  await expect(board.getByText("1 legs covered; 1 legs with leaders.")).toBeVisible();
  expect(await planCommand(l, board.getByRole("button", { name: "Publish this validated plan" }), "publish")).toBe(200);
  await board.getByRole("button", { name: "Reload current plan" }).click();
  await expect(board.getByText("Assignment 1: Outbound — Assigned; driver not acknowledged.")).toBeVisible();
  await expect(board.getByText(/Request leg 1: Return — With leaders\./)).toBeVisible();

  const stored = async () => ({
    assignments: await rows<{ direction: string; request_id: string }>(
      "SELECT direction, request_id::text FROM dispatch_assignment_leg WHERE tenant_id = $1 AND occurrence_id = $2 AND active ORDER BY direction", [ward.wardId, occurrenceId]),
    outbox: await count("SELECT count(*) AS n FROM domain_outbox WHERE tenant_id = $1 AND intent = 'messaging.dispatch'", [ward.wardId]),
    plans: await count("SELECT count(*) AS n FROM dispatch_plan WHERE tenant_id = $1 AND occurrence_id = $2", [ward.wardId, occurrenceId]),
  });
  const first = await stored();
  expect(first.assignments, "one outbound assignment, none for return").toEqual([{ direction: "outbound", request_id: requestId }]);
  expect(first.outbox).toBe(1);

  // Publishing again adds nothing.
  await planCommand(l, board.getByRole("button", { name: "Prepare validated plan" }), "prepare");
  const again = board.getByRole("button", { name: "Publish this validated plan" });
  if (await again.count()) await planCommand(l, again, "publish");
  await board.getByRole("button", { name: "Reload current plan" }).click();
  await expect(board.getByText("Assignment 1: Outbound — Assigned; driver not acknowledged.")).toBeVisible();
  expect(await stored()).toEqual(first);

  // --- The driver acknowledges.
  await d.getByRole("button", { name: "Reload my published plan" }).click();
  await d.getByRole("button", { name: "Acknowledge this outbound plan" }).click();
  await expect(d.getByText("Acknowledgment recorded")).toBeVisible();
  await expect(d.getByRole("button", { name: "Acknowledge this return plan" })).toHaveCount(0);
  expect(await count("SELECT count(*) AS n FROM dispatch_driver_ack WHERE tenant_id = $1", [ward.wardId])).toBe(1);

  // --- After reload the rider, driver and leader each see the same commitment, with return unmet.
  await reloadAndRecheck(d);
  await chooseRideDate(d, today, nextSunday);
  await d.getByRole("button", { name: "Offer to drive" }).click();
  await expect(d.getByText("Acknowledgment recorded")).toBeVisible();
  await reloadAndRecheck(l);
  await chooseRideDate(l, today, nextSunday);
  await l.getByRole("button", { name: "Leader coordination" }).click();
  await expect(board.getByText("Assignment 1: Outbound — Assigned; driver acknowledged.")).toBeVisible();
  await expect(board.getByText(/Request leg 1: Return — With leaders\./)).toBeVisible();
  await reloadAndRecheck(riderSeat.page);
  await chooseRideDate(riderSeat.page, today, nextSunday);
  await riderSeat.page.getByRole("button", { name: "Request or check a ride" }).click();
  const rideStatus = riderSeat.page.getByRole("region", { name: "Your ride status" });
  await expect(rideStatus.getByRole("region", { name: "Outbound status" }).getByText(/assigned|confirmed ride|driver/i).first()).toBeVisible();
  await expect(rideStatus.getByRole("region", { name: "Return status" }).getByText(/no return|not yet|with leaders|unmet/i).first()).toBeVisible();

  // --- A member of another ward is refused.
  const other = seedWard({ "ward-name": `Lakeside Ward ${tag}`, timezone, "leader-name": "Omar", "leader-phone": phone(4) });
  const outsider = await open(browser, other.invitationUrl);
  await outsider.page.getByRole("button", { name: "Sign in to an existing account" }).click();
  await phoneCode(outsider.page, other.leaderPhone);
  await expect(outsider.page.getByRole("button", { name: "Sign out" })).toBeVisible();
  const asked = await outsider.page.evaluate(async ({ occurrence, wards }) => {
    const csrf = document.cookie.split("; ").find((part) => /csrf/i.test(part))?.split("=")[1] ?? "";
    const answers: { path: string; ward: string; status: number }[] = [];
    for (const ward of wards) {
      for (const [method, path] of [["GET", `/v1/dispatch/occurrences/${occurrence}`], ["POST", `/v1/dispatch/occurrences/${occurrence}/publish`], ["GET", `/v1/supply/self?occurrenceId=${occurrence}`]] as const) {
        const response = await fetch(path, { method, credentials: "same-origin", cache: "no-store",
          headers: { accept: "application/json", "x-seats-ward": ward, ...(method === "POST" ? { "content-type": "application/json", "x-seats-csrf": csrf } : {}) },
          ...(method === "POST" ? { body: "{}" } : {}) });
        answers.push({ path, ward, status: response.status });
      }
    }
    return answers;
  }, { occurrence: occurrenceId, wards: [other.wardId, ward.wardId] });
  for (const answer of asked) expect([400, 401, 403, 404, 409, 422], `${answer.path} as ward ${answer.ward}`).toContain(answer.status);
  expect(await stored()).toEqual(first);

  for (const seat of [leader, riderSeat, driverSeat, outsider]) await seat.context.close();
});

// RD-3 also asks: "a request cancelled before publication is not assigned". The cancel step is
// RD-2b's (cancel-stop.spec.ts). It runs in its own ward: the first-Sunday publication path covers
// exactly one request per Sunday and refuses a Sunday that has any other request, cancelled or not
// (first-sunday-coverage.ts), so a cancelled request beside the published one would block it.
test("a request cancelled before publication is not assigned", async ({ browser }, testInfo) => {
  test.setTimeout(300_000);
  const { n, phone, tag } = people(testInfo.project.name, 10);
  const timezone = "America/New_York";
  const joinCode = `CANCEL-${tag}-2026`;
  const rider = { name: "Cara", birthDate: "1991-02-11", phone: phone(1) };
  const driver = { name: "Drew", birthDate: "1984-07-21", phone: phone(2) };
  await fetch(`http://127.0.0.1:${envValue("WEB_PORT")}/v1/auth/csrf`).catch(() => undefined);
  const ward = seedWard({ "ward-name": `Cedar Ward ${tag}`, timezone, "leader-name": "Lou", "leader-phone": phone(0) });
  const leader = await open(browser, ward.invitationUrl);
  await leader.page.getByRole("button", { name: "Sign in to an existing account" }).click();
  await phoneCode(leader.page, ward.leaderPhone);
  await expect(leader.page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await leader.page.getByRole("button", { name: "Join requests", exact: true }).click();
  await leader.page.getByLabel("New community join code").fill(joinCode);
  await leader.page.getByRole("button", { name: "Set join code" }).click();
  await expect(leader.page.getByText("Join code set.")).toBeVisible();
  await leader.page.getByRole("button", { name: "Accept ride matching policy" }).click();
  await expect(leader.page.getByText("Ride matching policy accepted.")).toBeVisible();
  await leader.page.getByRole("button", { name: "Accept assignment contact policy" }).click();
  await expect(leader.page.getByText("Assignment contact policy accepted.")).toBeVisible();
  const riderSeat = await open(browser, ward.invitationUrl);
  await signUp(riderSeat.page, rider, joinCode);
  const driverSeat = await open(browser, ward.invitationUrl);
  await signUp(driverSeat.page, driver, joinCode);
  await leader.page.getByRole("button", { name: "Check join requests" }).click();
  for (const person of [rider, driver]) {
    await leader.page.getByRole("button", { name: `Approve ${person.name}` }).click();
    await expect(leader.page.getByText(`Approved ${person.name}.`)).toBeVisible();
  }
  await acceptMembership(riderSeat.page, "Rider");
  await acceptMembership(driverSeat.page, "Driver");
  await saveRideFacts(driverSeat.page);

  // --- The rider asks for both legs, then cancels before anything is published.
  const r = riderSeat.page;
  await saveRideFacts(r);
  const { today, nextSunday } = wardDates(timezone);
  const occurrenceId = await chooseRideDate(r, today, nextSunday);
  const requestId = await requestBothLegs(r, `${n}4 Fictional Court`);
  await r.getByRole("button", { name: "Cancel this ride request" }).click();
  await expect(r.getByText("This cancels both your outbound and return ride for this date.")).toBeVisible();
  await r.getByRole("button", { name: "Yes, cancel my request" }).click();
  await expect(r.getByText("Your ride request is cancelled.")).toBeVisible();

  // --- A driver offers outbound for that Sunday.
  const d = driverSeat.page;
  await agreeToTexts(d);
  expect(await chooseRideDate(d, today, nextSunday)).toBe(occurrenceId);
  await d.getByRole("button", { name: "Offer to drive" }).click();
  const status = d.getByRole("group", { name: "Are you currently a full-time missionary?" });
  const vehicle = d.getByRole("group", { name: "Declare your first vehicle" });
  const offer = d.getByRole("region", { name: "Offer a ride" });
  await expect(status.or(vehicle).first()).toBeVisible();
  if (await status.count()) {
    await status.getByLabel("No").check();
    await d.getByRole("button", { name: "Save driver status" }).click();
  }
  await expect(vehicle).toBeVisible();
  const language = d.getByLabel("Preferred message language");
  if (await language.count()) await language.selectOption("en");
  const household = d.getByLabel(/Create my household in this community/);
  if (await household.count()) await household.check();
  await d.getByLabel("Vehicle name").fill(`Green van ${n}`);
  await d.getByLabel("Usable seats including the driver").fill("5");
  await d.getByLabel("Usable child-restraint positions").fill("0");
  await d.getByLabel("Volunteer preference").selectOption("every_week");
  await d.getByLabel("I have a current driver's license.").check();
  await d.getByLabel("I volunteer to drive.").check();
  await d.getByRole("button", { name: "Save vehicle" }).click();
  await expect(offer).toBeVisible();
  await offer.getByRole("group", { name: "Offer outbound" }).getByLabel("Yes").check();
  await offer.getByRole("group", { name: "Offer return" }).getByLabel("No").check();
  await offer.getByLabel("Start point").fill(`${n}6 Fictional Garage`);
  await offer.getByLabel("Earliest leave (local time)").fill("08:00");
  await offer.getByLabel("I confirm this is the complete outbound ride-along list, including nobody if empty.").check();
  await offer.getByRole("button", { name: "Save offer" }).click();
  await expect(d.getByRole("region", { name: "Your saved offers" }).getByRole("heading", { name: "Saved availability offer" })).toBeVisible();

  // --- The leader tries to plan that Sunday: there is nothing to assign, and nothing is assigned.
  const l = leader.page;
  expect(await chooseRideDate(l, today, nextSunday)).toBe(occurrenceId);
  await l.getByRole("button", { name: "Leader coordination" }).click();
  const board = l.getByRole("region", { name: "Leader ride plan" });
  const prepared = await planCommand(l, board.getByRole("button", { name: "Prepare validated plan" }), "prepare");
  expect(prepared, "no plan can be prepared from a cancelled request").not.toBe(200);
  await expect(board.getByRole("button", { name: "Publish this validated plan" })).toHaveCount(0);
  expect(await rows("SELECT state FROM request_leg WHERE tenant_id = $1 AND request_id = $2 ORDER BY leg", [ward.wardId, requestId]))
    .toEqual([{ state: "cancelled" }, { state: "cancelled" }]);
  expect(await count("SELECT count(*) AS n FROM dispatch_assignment_leg WHERE tenant_id = $1 AND occurrence_id = $2", [ward.wardId, occurrenceId])).toBe(0);
  expect(await count("SELECT count(*) AS n FROM dispatch_plan WHERE tenant_id = $1 AND occurrence_id = $2", [ward.wardId, occurrenceId])).toBe(0);
  expect(await count("SELECT count(*) AS n FROM domain_outbox WHERE tenant_id = $1 AND intent = 'messaging.dispatch'", [ward.wardId])).toBe(0);
  for (const seat of [leader, riderSeat, driverSeat]) await seat.context.close();
});