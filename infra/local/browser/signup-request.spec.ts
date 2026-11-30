// RD-2 journey on a running stack with a fresh database: the ward's first leader, a first-time
// driver and a first-time rider get into Seats through the web UI, the leader approves both, and
// the rider asks for a ride to and from next Sunday's meeting.
//
// What is NOT done here: no session, membership, join code, occurrence, grant or one-time code is
// written or read through SQL. The database connection in this file only (a) runs nothing before
// the seed command and (b) reads rows back to check what the UI stored. One-time codes are read
// from the stack's mock sink, the way a person reads a text.
//
// Each viewport project uses its own ward and its own fictional people, because both projects run
// against the same database: the second project's counts are per ward and occurrence.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { expect as baseExpect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

// The NUC is shared and often short of memory: the API process can stall for several seconds at a
// time (seen: two unrelated requests finishing together after 7.7 s). Waits are generous; what is
// asserted is unchanged.
const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 30_000 });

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

/** The one documented seed command (infra/local/src/seed-ward.ts), run as a person would run it. */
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
  const response = await fetch(sinkUrl);
  const body = (await response.json()) as { messages: SinkRecord[] };
  return body.messages.filter((record) => record.message.to === phone);
}

/** Types the phone, asks for a code, reads the new mock text for that number from the sink, enters it. */
async function phoneCode(page: Page, phone: string): Promise<void> {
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
    expect(latest.message.delivery).toBe("mock");
    expect(latest.message.purpose).toBe("account-entry");
    code = /(\d{6})\s*$/.exec(latest.message.body ?? "")?.[1] ?? "";
    return code;
  }, { message: `a mock one-time code for ${phone} reaches the sink`, timeout: 30_000 }).toMatch(/^\d{6}$/);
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

/** A first-time person: phone code, then the join form with the ward's code. Ends waiting for approval. */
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
async function reloadAndRecheck(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await page.getByRole("button", { name: "Recheck community access" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

function wardDates(timeZone: string): { today: string; nextSunday: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const today = new Date(Date.UTC(get("year"), get("month") - 1, get("day")));
  const ahead = (7 - today.getUTCDay()) % 7 || 7; // the next Sunday after today, never today itself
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

async function expectBothLegsRequested(page: Page): Promise<void> {
  const status = page.getByRole("region", { name: "Your ride status" });
  await expect(status.getByRole("region", { name: "Outbound status" }).getByText("requested", { exact: true })).toBeVisible();
  await expect(status.getByRole("region", { name: "Return status" }).getByText("requested", { exact: true })).toBeVisible();
}

test("leader, driver and rider sign up, the leader approves, the rider requests both legs for next Sunday", async ({ browser }, testInfo) => {
  test.setTimeout(420_000);
  // Distinct fictional people and wards per viewport project (one database for both).
  const n = testInfo.project.name === "narrow-360" ? 1 : testInfo.project.name === "desktop-wide" ? 2 : 3;
  const timezone = "America/New_York";
  const joinCode = `RIVER-${n}-2026`;
  const rider = { name: `Rosa${n}`, birthDate: "1990-05-17", phone: `+1202555012${n}` };
  const driver = { name: `Dan${n}`, birthDate: "1985-09-03", phone: `+1202555013${n}` };

  // --- The only seeded state: one fictional ward and its first leader, from the one command.
  const ward = seedWard({ "ward-name": `Riverside Ward ${n}`, timezone, "leader-name": `Lena${n}`, "leader-phone": `+1202555011${n}` });
  expect(await count("SELECT count(*) AS n FROM membership WHERE tenant_id = $1", [ward.wardId])).toBe(1);
  for (const table of ["join_code", "join_request", "occurrence", "ride_request", "role_choice"]) {
    expect(await count(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1`, [ward.wardId]), `${table} starts empty`).toBe(0);
  }
  expect(await count("SELECT count(*) AS n FROM identity_session s JOIN person_auth_link l ON l.auth_user_id = s.user_id WHERE l.person_id = $1", [ward.leaderPersonId])).toBe(0);

  // --- The leader signs in with a phone code and sets the ward's join code.
  const leader = await open(browser, ward.invitationUrl);
  await leader.page.getByRole("button", { name: "Sign in to an existing account" }).click();
  await phoneCode(leader.page, ward.leaderPhone);
  await expect(leader.page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await leader.page.getByRole("button", { name: "Join requests", exact: true }).click();
  await leader.page.getByLabel("New community join code").fill(joinCode);
  await leader.page.getByRole("button", { name: "Set join code" }).click();
  await expect(leader.page.getByText("Join code set.")).toBeVisible();

  // --- A rider and a driver each sign up in their own browser context and wait.
  const riderSeat = await open(browser, ward.invitationUrl);
  await signUp(riderSeat.page, rider, joinCode);
  const driverSeat = await open(browser, ward.invitationUrl);
  await signUp(driverSeat.page, driver, joinCode);
  expect(await count("SELECT count(*) AS n FROM membership WHERE tenant_id = $1", [ward.wardId]), "asking to join grants nothing").toBe(1);

  // --- The leader approves both in the UI.
  await leader.page.getByRole("button", { name: "Check join requests" }).click();
  await leader.page.getByRole("button", { name: `Approve ${rider.name}` }).click();
  await expect(leader.page.getByText(`Approved ${rider.name}.`)).toBeVisible();
  await leader.page.getByRole("button", { name: `Approve ${driver.name}` }).click();
  await expect(leader.page.getByText(`Approved ${driver.name}.`)).toBeVisible();
  await expect(leader.page.getByText("Nobody is waiting for approval.")).toBeVisible();

  // --- Each accepts membership, and after a reload still sees the approved state.
  await acceptMembership(riderSeat.page, "Rider");
  await acceptMembership(driverSeat.page, "Driver");
  await reloadAndRecheck(riderSeat.page);
  await expect(riderSeat.page.getByRole("button", { name: "Request or check a ride" })).toBeVisible();
  await reloadAndRecheck(driverSeat.page);
  await expect(driverSeat.page.getByRole("button", { name: "Offer to drive" })).toBeVisible();
  const members = await rows<{ given_name: string; capabilities: string[]; rider: boolean; driver: boolean }>(
    `SELECT p.given_name, m.capabilities, c.rider, c.driver FROM membership m
     JOIN people_profile p ON p.tenant_id = m.tenant_id AND p.person_id = m.person_id
     LEFT JOIN role_choice c ON c.tenant_id = m.tenant_id AND c.person_id = m.person_id
     WHERE m.tenant_id = $1 AND p.given_name = ANY($2::text[]) ORDER BY p.given_name`, [ward.wardId, [rider.name, driver.name]]);
  expect(members).toEqual([
    { given_name: driver.name, capabilities: ["member"], rider: false, driver: true },
    { given_name: rider.name, capabilities: ["member"], rider: true, driver: false },
  ]);

  // --- The rider requests outbound and return for the next Sunday.
  const { today, nextSunday } = wardDates(timezone);
  const occurrenceId = await chooseRideDate(riderSeat.page, today, nextSunday);
  await riderSeat.page.getByRole("button", { name: "Request or check a ride" }).click();
  await riderSeat.page.getByLabel("Pickup address").fill(`${n}2 Fictional Lane`);
  await expect(riderSeat.page.getByLabel("Outbound ride needed")).toBeChecked();
  await expect(riderSeat.page.getByLabel("Return ride needed")).toBeChecked();
  const sent = riderSeat.page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/v1/demand/requests");
  await riderSeat.page.getByRole("button", { name: "Save request" }).click();
  const command = await sent;
  const committed = (await (await command.response())!.json()) as { family: string; requestId: string };
  expect(committed.family).toBe("committed");
  await expectBothLegsRequested(riderSeat.page);

  // --- After a reload both legs still show as requested.
  await reloadAndRecheck(riderSeat.page);
  expect(await chooseRideDate(riderSeat.page, today, nextSunday)).toBe(occurrenceId);
  await riderSeat.page.getByRole("button", { name: "Request or check a ride" }).click();
  await expectBothLegsRequested(riderSeat.page);
  await expect(riderSeat.page.getByText(`Your pickup: ${n}2 Fictional Lane`)).toBeVisible();

  // --- The database holds exactly one request with two legs for that occurrence.
  const stored = async () => ({
    requests: await rows<{ request_id: string; local_date: string; kind: string }>(
      `SELECT r.request_id::text, o.local_date::text, o.kind FROM ride_request r
       JOIN occurrence o ON o.tenant_id = r.tenant_id AND o.occurrence_id = r.occurrence_id
       WHERE r.tenant_id = $1 AND r.occurrence_id = $2`, [ward.wardId, occurrenceId]),
    legs: await rows<{ leg: string; intent: string; state: string }>(
      `SELECT l.leg, l.intent, l.state FROM request_leg l JOIN ride_request r ON r.tenant_id = l.tenant_id AND r.request_id = l.request_id
       WHERE r.tenant_id = $1 AND r.occurrence_id = $2 ORDER BY l.leg`, [ward.wardId, occurrenceId]),
    riderLegs: await count("SELECT count(*) AS n FROM request_rider_leg WHERE tenant_id = $1 AND occurrence_id = $2 AND active", [ward.wardId, occurrenceId]),
    outbox: await count("SELECT count(*) AS n FROM domain_outbox WHERE tenant_id = $1 AND intent = 'demand.request_submitted'", [ward.wardId]),
  });
  const first = await stored();
  expect(first.requests).toEqual([{ request_id: committed.requestId, local_date: nextSunday, kind: "sunday" }]);
  expect(first.legs.map((leg) => [leg.leg, leg.intent])).toEqual([["outbound", "required"], ["return", "required"]]);
  expect(first.legs.every((leg) => ["awaiting_confirmation", "confirmed", "late_pending"].includes(leg.state))).toBe(true);
  expect(first.riderLegs).toBe(2);
  expect(first.outbox).toBe(1);

  // --- Sending the very same command again (same id, same body, the rider's own session) leaves one.
  const replay = await riderSeat.page.evaluate(async ({ body, headers }) => {
    const response = await fetch("/v1/demand/requests", { method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { "content-type": "application/json", "x-seats-ward": headers["x-seats-ward"]!, "x-seats-csrf": headers["x-seats-csrf"]! }, body });
    return { status: response.status, body: (await response.json()) as { family: string; requestId?: string } };
  }, { body: command.postData() ?? "", headers: command.headers() });
  expect(replay).toEqual({ status: 200, body: expect.objectContaining({ family: "already_applied", requestId: committed.requestId }) });
  expect(await stored()).toEqual(first);

  // --- A signed-in member of a second ward cannot read that request.
  const other = seedWard({ "ward-name": `Lakeside Ward ${n}`, timezone, "leader-name": `Omar${n}`, "leader-phone": `+1202555014${n}` });
  const outsider = await open(browser, other.invitationUrl);
  await outsider.page.getByRole("button", { name: "Sign in to an existing account" }).click();
  await phoneCode(outsider.page, other.leaderPhone);
  await expect(outsider.page.getByRole("button", { name: "Sign out" })).toBeVisible();
  const asked = await outsider.page.evaluate(async ({ requestId, occurrence, wards }) => {
    const answers: { path: string; ward: string; status: number; body: string }[] = [];
    for (const ward of wards) {
      for (const path of [`/v1/demand/requests/${requestId}`, `/v1/demand/own-requests?occurrenceId=${occurrence}`]) {
        const response = await fetch(path, { credentials: "same-origin", cache: "no-store", headers: { accept: "application/json", "x-seats-ward": ward } });
        answers.push({ path, ward, status: response.status, body: await response.text() });
      }
    }
    return answers;
  }, { requestId: committed.requestId, occurrence: occurrenceId, wards: [other.wardId, ward.wardId] });
  expect(asked).toHaveLength(4);
  for (const answer of asked) {
    // The request itself is always refused. Under the first ward's header the outsider is no member,
    // so everything is refused. Under their OWN ward's header they are a real member asking for
    // their own requests on an occurrence id that ward does not have: that index is an empty list,
    // the same answer any unknown occurrence id gets, and it names nothing.
    if (answer.path.startsWith("/v1/demand/own-requests") && answer.ward === other.wardId && answer.status === 200) {
      expect(JSON.parse(answer.body), `${answer.path} as ward ${answer.ward}`).toEqual({ value: { requestIds: [], openRequestIds: [] } });
    } else {
      expect([403, 404], `${answer.path} as ward ${answer.ward}`).toContain(answer.status);
    }
    expect(answer.body).not.toContain(committed.requestId);
    expect(answer.body).not.toContain("Fictional Lane");
  }
  // The same person at the first ward's link is not let in at all.
  await outsider.page.goto(ward.invitationUrl);
  await outsider.page.getByRole("button", { name: "Recheck community access" }).click();
  await expect(outsider.page.getByText("Community access could not be confirmed.")).toBeVisible();
  await expect(outsider.page.getByRole("button", { name: "Sign out" })).toHaveCount(0);

  // Every one-time code went to its own synthetic number, labelled mock.
  for (const phone of [ward.leaderPhone, rider.phone, driver.phone, other.leaderPhone]) {
    const mine = await sinkMessages(phone);
    expect(mine.length, `codes for ${phone}`).toBeGreaterThanOrEqual(1);
    expect(mine.every((record) => record.delivery === "mock" && /^MOCK OTP/.test(record.message.body ?? ""))).toBe(true);
  }
  for (const seat of [leader, riderSeat, driverSeat, outsider]) await seat.context.close();
});
