// Seeds ONE fictional ward and its first leader into a local stack's database. This is the only
// state a journey starts from: everyone else signs up through the web UI and is approved by this
// leader. Nothing here creates a join code, a request, an offer, an occurrence or a second member.
//
//   node --import tsx infra/local/src/seed-ward.ts <stack> [--ward-name "Riverside Ward"]
//     [--timezone America/New_York] [--leader-name Lena] [--leader-phone +12025550101]
//     [--leader-birth-date 1980-04-12] [--meeting-start 11:00] [--venue "Riverside meetinghouse"]
//     [--meetinghouse-file <path to a local untracked JSON file: {"address": "...", "lat": 0, "lon": 0}>]
//
// Without --meetinghouse-file the ward gets a fictional sample meetinghouse (SAMPLE_MEETINGHOUSE).
//
// <stack> is an env-file stem under infra/local/environments (seats-local, ...). The owner
// DATABASE_URL in that file must point at 127.0.0.1. Prints one JSON line with the new ids and the
// invitation URL the leader opens. Run it again with another ward name and leader phone to add a
// second ward (the "member of another ward" in the refusal checks).
//
// What it writes, in one transaction on the owner connection (the same rows a running Seats
// creates for a member, plus the two only an operator can create):
//   tenant + tenant_stream          the ward and its version stream
//   event_series (kind sunday)      the ward's weekly Sunday meeting; Sundays are made from it on demand
//   person, people_profile, membership [member, super-leader], contact_point (verified sign-in phone)
//   identity_user (verified phone) + person_auth_link   so the leader signs in with a phone code
// The leader still signs in through the real account-entry flow; no session or code is created here.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { realPhonesAllowed, signInPhonePattern } from "../../../packages/shared/src/config.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

export interface SeedWardInput {
  wardName: string;
  timezone: string;
  leaderName: string;
  leaderPhone: string;
  leaderBirthDate: string;
  meetingStart: string;
  venue: string;
}
export interface SeededWard {
  wardId: string;
  wardName: string;
  timezone: string;
  seriesId: string;
  leaderPersonId: string;
  leaderName: string;
  leaderPhone: string;
}

export const SEED_DEFAULTS: SeedWardInput = {
  wardName: "Riverside Ward",
  timezone: "America/New_York",
  leaderName: "Lena",
  leaderPhone: "+12025550101",
  leaderBirthDate: "1980-04-12",
  meetingStart: "11:00",
  venue: "Riverside meetinghouse",
};

export interface Meetinghouse {
  address: string;
  lat: number;
  lon: number;
}

/** The default sample meetinghouse: an invented address at the synthetic local point. Not a real place. */
export const SAMPLE_MEETINGHOUSE: Meetinghouse = { address: "100 Sample Chapel Way, Riverside (fictional sample)", lat: 40, lon: -75 };

/** Checks a meetinghouse. Messages name the field and the rule, never the value. */
export function checkMeetinghouse(value: { address?: unknown; lat?: unknown; lon?: unknown }, where: string): Meetinghouse {
  const { address, lat, lon } = value;
  if (typeof address !== "string" || !address.trim()) throw new Error(`${where} needs a non-empty address`);
  if (typeof lat !== "number" || !(lat >= -90 && lat <= 90)) throw new Error(`${where} needs lat between -90 and 90`);
  if (typeof lon !== "number" || !(lon >= -180 && lon <= 180)) throw new Error(`${where} needs lon between -180 and 180`);
  return { address: address.trim(), lat, lon };
}

/** Reads a meetinghouse from a local, untracked JSON file: {"address": "...", "lat": 0, "lon": 0}. */
export function readMeetinghouseFile(file: string): Meetinghouse {
  const value = JSON.parse(readFileSync(file, "utf8")) as Partial<Meetinghouse> | null;
  return checkMeetinghouse(value ?? {}, "meetinghouse file");
}

function envValue(text: string, key: string): string {
  const line = text.split(/\r?\n/).find((entry) => entry.startsWith(`${key}=`));
  if (!line) throw new Error(`missing ${key} in the stack env file`);
  return line.slice(key.length + 1);
}

/** The stack's env file values a journey needs: owner database URL and the public web origin. */
export function stackTarget(stack: string): { ownerUrl: string; webOrigin: string; sinkOrigin: string; otpProvider: string | undefined } {
  if (!/^seats-[a-z0-9-]+$/.test(stack)) throw new Error(`refusing stack name ${stack}`);
  const text = readFileSync(path.join(here, "..", "environments", `${stack}.env`), "utf8");
  if (envValue(text, "COMPOSE_PROJECT_NAME") !== stack) throw new Error(`env file is not stack ${stack}`);
  const ownerUrl = envValue(text, "DATABASE_URL");
  const parsed = new URL(ownerUrl);
  if (parsed.hostname !== "127.0.0.1" || parsed.port !== envValue(text, "POSTGRES_PORT")) {
    throw new Error("refusing a database that is not this stack's loopback PostgreSQL");
  }
  if ((text.match(/^SEATS_ENV=(.*)$/m)?.[1] ?? "local") === "production") throw new Error("refusing a production environment");
  return {
    ownerUrl,
    webOrigin: `http://127.0.0.1:${envValue(text, "WEB_PORT")}`,
    sinkOrigin: `http://127.0.0.1:${envValue(text, "SINK_PORT")}`,
    // The stack's own sign-in provider setting decides the phone rule (docs/setup/sign-in.md).
    otpProvider: text.split(/\r?\n/).find((entry) => entry.startsWith("OTP_PROVIDER="))?.slice("OTP_PROVIDER=".length),
  };
}

// 555-only unless the stack's real sign-in provider is explicitly configured (OTP_PROVIDER=twilio-verify).
export async function seedWard(
  ownerUrl: string,
  input: SeedWardInput,
  env: { OTP_PROVIDER?: string | undefined } = {},
  meetinghouse: Meetinghouse = SAMPLE_MEETINGHOUSE,
): Promise<SeededWard> {
  if (!input.wardName.trim() || !input.leaderName.trim() || !input.venue.trim()) throw new Error("ward name, leader name and venue are required");
  if (!signInPhonePattern(env).test(input.leaderPhone)) {
    throw new Error(realPhonesAllowed(env) ? "leader phone must be a US number in +1NXXNXXXXXX form" : "leader phone must be a fictional +1NXX55501XX number");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.leaderBirthDate)) throw new Error("leader birth date must be YYYY-MM-DD");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.meetingStart)) throw new Error("meeting start must be HH:MM");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: input.timezone });
  } catch {
    throw new Error(`unknown timezone ${input.timezone}`);
  }
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    const taken = await client.query(
      `SELECT 1 FROM identity_user WHERE phone_number = $1
       UNION ALL SELECT 1 FROM contact_point WHERE kind = 'phone' AND value = $1 AND state IN ('unverified', 'pending', 'verified')`,
      [input.leaderPhone],
    );
    if (taken.rowCount) throw new Error(`phone ${input.leaderPhone} already belongs to someone in this database`);
    const sameName = await client.query("SELECT 1 FROM tenant WHERE name = $1", [input.wardName.trim()]);
    if (sameName.rowCount) throw new Error(`a ward named ${input.wardName.trim()} already exists in this database`);
    const ids = (
      await client.query<{ ward: string; series: string; person: string; contact: string; identity: string }>(
        `SELECT gen_random_uuid()::text AS ward, gen_random_uuid()::text AS series, gen_random_uuid()::text AS person,
                gen_random_uuid()::text AS contact, gen_random_uuid()::text AS identity`,
      )
    ).rows[0]!;
    await client.query(
      "INSERT INTO tenant (tenant_id, name, timezone, meetinghouse_address, meetinghouse_lat, meetinghouse_lon) VALUES ($1::uuid, $2, $3, $4, $5, $6)",
      [ids.ward, input.wardName.trim(), input.timezone, meetinghouse.address, meetinghouse.lat, meetinghouse.lon],
    );
    await client.query("INSERT INTO tenant_stream (tenant_id, version) VALUES ($1::uuid, 0)", [ids.ward]);
    await client.query(
      `INSERT INTO event_series (tenant_id, series_id, label, start_local, duration_minutes, venue, effective_from, version, kind)
       VALUES ($1::uuid, $2::uuid, 'Sunday meeting', $3::time, 60, $4, (clock_timestamp() AT TIME ZONE $5)::date, 1, 'sunday')`,
      [ids.ward, ids.series, input.meetingStart, input.venue.trim(), input.timezone],
    );
    await client.query("INSERT INTO person (person_id, display_name, created_at) VALUES ($1::uuid, $2, clock_timestamp())", [ids.person, input.leaderName.trim()]);
    await client.query(
      `INSERT INTO people_profile (tenant_id, person_id, given_name, birth_date, sex, car_seat_need, account_state, created_by, created_at)
       VALUES ($1::uuid, $2::uuid, $3, $4::date, 'unspecified', 'none', 'claimed', $2::uuid, clock_timestamp())`,
      [ids.ward, ids.person, input.leaderName.trim(), input.leaderBirthDate],
    );
    await client.query("INSERT INTO membership (tenant_id, person_id, capabilities) VALUES ($1::uuid, $2::uuid, $3::text[])", [
      ids.ward,
      ids.person,
      ["member", "super-leader"],
    ]);
    await client.query(
      `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at, verified_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'phone', $4, 'verified', true, $3::uuid, clock_timestamp(), clock_timestamp())`,
      [ids.ward, ids.contact, ids.person, input.leaderPhone],
    );
    await client.query(
      `INSERT INTO identity_user (id, name, email, email_verified, created_at, updated_at, phone_number, phone_number_verified)
       VALUES ($1::uuid, $2, $1::text || '@phone.seats.invalid', false, clock_timestamp(), clock_timestamp(), $3, true)`,
      [ids.identity, input.leaderName.trim(), input.leaderPhone],
    );
    await client.query("INSERT INTO person_auth_link (person_id, auth_user_id, linked_at) VALUES ($1::uuid, $2::uuid, clock_timestamp())", [ids.person, ids.identity]);
    await client.query("COMMIT");
    return {
      wardId: ids.ward,
      wardName: input.wardName.trim(),
      timezone: input.timezone,
      seriesId: ids.series,
      leaderPersonId: ids.person,
      leaderName: input.leaderName.trim(),
      leaderPhone: input.leaderPhone,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

const FLAGS: Record<string, keyof SeedWardInput> = {
  "--ward-name": "wardName",
  "--timezone": "timezone",
  "--leader-name": "leaderName",
  "--leader-phone": "leaderPhone",
  "--leader-birth-date": "leaderBirthDate",
  "--meeting-start": "meetingStart",
  "--venue": "venue",
};

export function parseSeedArgs(argv: readonly string[]): { stack: string; input: SeedWardInput } {
  const [stack, ...rest] = argv;
  if (!stack || stack.startsWith("--")) throw new Error("usage: seed-ward.ts <stack> [--ward-name ...] [--leader-phone ...]");
  const input = { ...SEED_DEFAULTS };
  for (let index = 0; index < rest.length; index += 2) {
    const key = FLAGS[rest[index] ?? ""];
    const value = rest[index + 1];
    if (!key || value === undefined) throw new Error(`unknown or incomplete option ${rest[index]}`);
    input[key] = value;
  }
  return { stack, input };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  try {
    // --meetinghouse-file <path> is taken out first; the rest are the text options above.
    const args = process.argv.slice(2);
    const at = args.indexOf("--meetinghouse-file");
    const file = at < 0 ? [] : args.splice(at, 2);
    if (at >= 0 && file[1] === undefined) throw new Error("--meetinghouse-file needs a path");
    const meetinghouse = file[1] === undefined ? SAMPLE_MEETINGHOUSE : readMeetinghouseFile(file[1]);
    const { stack, input } = parseSeedArgs(args);
    const target = stackTarget(stack);
    const seeded = await seedWard(target.ownerUrl, input, { OTP_PROVIDER: target.otpProvider }, meetinghouse);
    process.stdout.write(`${JSON.stringify({ ...seeded, invitationUrl: `${target.webOrigin}/?community=${seeded.wardId}` })}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
