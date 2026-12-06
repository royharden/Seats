// One-command local start: a thin wrapper over stack.ts, host-stack.ts and seed-ward.ts.
//
//   pnpm local:start [stack] [--ports web,api,sink,postgres]
//
// With no arguments and no settings it starts the `seats-local` stack with every provider mocked,
// seeds the fictional sample ward once, and prints the web address. It reads two optional,
// git-ignored files and never prints a value from either:
//   .env.local                   provider settings (names in .env.local.example, docs/setup/README.md)
//   infra/local/ward.local.json  the ward and first leader to create instead of the sample ward,
//                                and optionally its meetinghouse (ward-meetinghouse.ts)
// The stack's own file, infra/local/environments/<stack>.env, is created from the template on the
// first run. A provider setting may live in either file; the same name with two different values
// is refused. With OTP_PROVIDER=twilio-verify the app runs as host processes on 127.0.0.1
// (docs/setup/sign-in.md) and this command stays in the foreground until Ctrl+C.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { realPhonesAllowed } from "../../../packages/shared/src/config.ts";
import { parseEnv } from "./reservation.ts";
import { SAMPLE_MEETINGHOUSE, SEED_DEFAULTS, seedWard, stackTarget, type SeedWardInput } from "./seed-ward.ts";
import { MEETINGHOUSE_KEYS, meetinghouseSpecFrom, resolveMeetinghouse, type MeetinghouseSpec } from "./ward-meetinghouse.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const DEFAULT_STACK = "seats-local";
// This laptop's reserved numbers for the default stack (machine port ledger, SEATS/local).
const DEFAULT_PORTS = { web: 20272, api: 20273, sink: 20274, postgres: 20275 } as const;
type Ports = Record<keyof typeof DEFAULT_PORTS, number>;
type Env = Readonly<Record<string, string | undefined>>;

/** Every provider setting, by name. Selectors map their values to mock or real. */
export const PROVIDER_SELECTORS = {
  SMS_PROVIDER: { label: "Ride texts", mock: "sink", real: "twilio", needs: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_MESSAGING_SERVICE_SID", "SMS_SUBMISSION_WITNESS_KEY"] },
  OTP_PROVIDER: { label: "Sign-in codes", mock: "local", real: "twilio-verify", needs: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_VERIFY_SERVICE_SID"] },
  GEO_PROVIDER: { label: "Addresses and drive times", mock: "fixture", real: "geoapify", needs: ["GEOAPIFY_API_KEY"] },
} as const;
export const PROVIDER_NAMES: readonly string[] = [...new Set([...Object.keys(PROVIDER_SELECTORS),
  ...Object.values(PROVIDER_SELECTORS).flatMap((selector) => [...selector.needs]), "SMS_WEBHOOK_PUBLIC_URL"])];

const isSet = (value: string | undefined) => value !== undefined && value.trim() !== "";

/** Provider settings from .env.local and the stack file, as one set. Errors name a variable, never a value. */
export function mergeProviderSettings(local: Env, stackFile: Env): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const name of PROVIDER_NAMES) {
    const a = local[name], b = stackFile[name];
    if (isSet(a) && isSet(b) && a !== b) throw new Error(`${name} is set to two different values (.env.local and the stack env file); keep one`);
    const value = isSet(a) ? a : b;
    if (isSet(value)) merged[name] = value!;
  }
  return merged;
}

/** What to print: setting names and mock/real/set/MISSING only. */
export function providerSummary(env: Env): { lines: string[]; allMock: boolean } {
  const lines: string[] = [];
  let allMock = true;
  for (const [name, selector] of Object.entries(PROVIDER_SELECTORS)) {
    const value = env[name];
    if (!isSet(value) || value === selector.mock) { lines.push(`  ${selector.label}: mock (${name})`); continue; }
    if (value !== selector.real) throw new Error(`${name} has an unrecognised setting; use ${selector.mock} or ${selector.real}`);
    allMock = false;
    const missing = selector.needs.filter((need) => !isSet(env[need]));
    lines.push(`  ${selector.label}: REAL (${name})${missing.length ? `; MISSING ${missing.join(", ")}` : `; ${selector.needs.join(", ")} set`}`);
  }
  // Replies are handled only when the app runs as local processes, which this command does only with
  // real sign-in codes on (docs/setup/texting-replies.md). Say so instead of a bare "set".
  const replies = !isSet(env.SMS_WEBHOOK_PUBLIC_URL) ? "off"
    : !isSet(env.TWILIO_AUTH_TOKEN) ? "set; MISSING TWILIO_AUTH_TOKEN"
    : env.OTP_PROVIDER === PROVIDER_SELECTORS.OTP_PROVIDER.real ? "set"
    : "set, but NOT in use: replies work only with real sign-in codes on (docs/setup/texting-replies.md)";
  lines.push(`  Text replies webhook: ${replies} (SMS_WEBHOOK_PUBLIC_URL)`);
  return { lines, allMock };
}

function wardJson(json: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { throw new Error("ward.local.json is not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("ward.local.json must be one JSON object");
  return parsed as Record<string, unknown>;
}

/** ward.local.json: any of the seed's fields over the sample defaults; unknown keys are refused.
 * The meetinghouse fields are read by wardMeetinghouseFrom. */
export function wardInputFrom(json: string): SeedWardInput {
  const input = { ...SEED_DEFAULTS };
  for (const [key, value] of Object.entries(wardJson(json))) {
    if ((MEETINGHOUSE_KEYS as readonly string[]).includes(key)) continue;
    if (!Object.hasOwn(SEED_DEFAULTS, key)) throw new Error(`ward.local.json has an unknown field ${key}`);
    if (typeof value !== "string") throw new Error(`ward.local.json field ${key} must be text`);
    input[key as keyof SeedWardInput] = value;
  }
  return input;
}

/** The meetinghouse fields of ward.local.json (meetinghouseAddress, optional lat/lon), or null. */
export function wardMeetinghouseFrom(json: string): MeetinghouseSpec | null {
  return meetinghouseSpecFrom(wardJson(json));
}

/** A stack env file from lead.template.env: the stack's own names, database and ports. */
export function stackEnvFromTemplate(template: string, stack: string, ports: Ports): string {
  if (!/^seats-[a-z0-9-]+$/.test(stack)) throw new Error(`refusing stack name ${stack}`);
  const database = stack.replace(/-/g, "_");
  const body = template.split(/\r?\n/).filter((line) => !line.startsWith("#")).join("\n")
    .replaceAll("seats-local", stack).replaceAll("seats_local", database)
    .replace("WEB_PORT=0", `WEB_PORT=${ports.web}`).replace("API_PORT=0", `API_PORT=${ports.api}`)
    .replace("SINK_PORT=0", `SINK_PORT=${ports.sink}`).replace("POSTGRES_PORT=0", `POSTGRES_PORT=${ports.postgres}`)
    .replaceAll("@127.0.0.1:0/", `@127.0.0.1:${ports.postgres}/`);
  return `# Created by pnpm local:start from lead.template.env. Local fixture values only.\n${body.trim()}\nLOCAL_PUBLICATION_PROFILE=local-compose\n`;
}

export function parseStartArgs(argv: readonly string[]): { stack: string; ports: Ports | undefined } {
  let stack = DEFAULT_STACK, ports: Ports | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--ports") {
      // PowerShell splits an unquoted a,b,c,d into four arguments; accept both shapes.
      const given: string[] = [];
      while (argv[index + 1] !== undefined && !argv[index + 1]!.startsWith("--")) given.push(argv[index += 1]!);
      const numbers = given.join(",").split(",").map(Number);
      if (numbers.length !== 4 || numbers.some((n) => !Number.isInteger(n) || n < 1024 || n > 65535)) throw new Error("--ports needs four numbers: web,api,sink,postgres");
      ports = { web: numbers[0]!, api: numbers[1]!, sink: numbers[2]!, postgres: numbers[3]! };
    } else if (!arg.startsWith("--") && index === 0) stack = arg;
    else throw new Error("usage: pnpm local:start [stack] [--ports web,api,sink,postgres]");
  }
  return { stack, ports };
}

function runNode(script: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd = root): void {
  const result = spawnSync(process.execPath, script.endsWith(".ts") ? ["--import", "tsx", script, ...args] : [script, ...args], { cwd, env, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.signal) return; // Ctrl+C on the foreground host processes
  if (result.status !== 0) throw new Error(`${path.basename(script)} ${args.join(" ")} stopped with exit code ${result.status}`);
}

/** Seeds once. A ward of the same name already in the database is left as it is, except that a
 * meetinghouse given in ward.local.json is set on it (geocoded only when it is not already stored). */
async function ensureWard(ownerUrl: string, input: SeedWardInput, settings: Readonly<Record<string, string>>,
  spec: MeetinghouseSpec | null): Promise<{ wardId: string; created: boolean; meetinghouseNote: string | null }> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const existing = await client.query<{ id: string; address: string | null; lat: number | null; lon: number | null }>(
      "SELECT tenant_id::text AS id, meetinghouse_address AS address, meetinghouse_lat AS lat, meetinghouse_lon AS lon FROM tenant WHERE name = $1",
      [input.wardName.trim()]);
    const row = existing.rows[0];
    if (row) {
      if (spec === null) return { wardId: row.id, created: false, meetinghouseNote: null };
      const stored = row.address === spec.address && row.lat !== null && (spec.lat === undefined || (row.lat === spec.lat && row.lon === spec.lon));
      if (stored) return { wardId: row.id, created: false, meetinghouseNote: "Meetinghouse: already set from ward.local.json; unchanged." };
      const resolved = await resolveMeetinghouse(spec, settings);
      if (resolved.meetinghouse === null) return { wardId: row.id, created: false, meetinghouseNote: resolved.note.replace("the sample location stays", "the ward's meetinghouse is unchanged") };
      const { address, lat, lon } = resolved.meetinghouse;
      await client.query("UPDATE tenant SET meetinghouse_address = $2, meetinghouse_lat = $3, meetinghouse_lon = $4 WHERE tenant_id = $1::uuid", [row.id, address, lat, lon]);
      return { wardId: row.id, created: false, meetinghouseNote: resolved.note };
    }
  } finally { await client.end(); }
  const resolved = spec === null ? null : await resolveMeetinghouse(spec, settings);
  const seeded = await seedWard(ownerUrl, input, { OTP_PROVIDER: settings.OTP_PROVIDER }, resolved?.meetinghouse ?? SAMPLE_MEETINGHOUSE);
  return { wardId: seeded.wardId, created: true, meetinghouseNote: resolved?.note ?? null };
}

async function main(argv: readonly string[]): Promise<void> {
  const { stack, ports } = parseStartArgs(argv);
  const say = (line: string) => process.stdout.write(`${line}\n`);
  const stackFile = path.join(here, "..", "environments", `${stack}.env`);
  if (!existsSync(stackFile)) {
    const chosen = ports ?? (stack === DEFAULT_STACK ? DEFAULT_PORTS : undefined);
    if (!chosen) throw new Error(`${stack}.env does not exist yet; pass --ports web,api,sink,postgres to create it`);
    writeFileSync(stackFile, stackEnvFromTemplate(readFileSync(path.join(here, "..", "environments", "lead.template.env"), "utf8"), stack, chosen), { flag: "wx" });
    say(`Created infra/local/environments/${stack}.env (git-ignored).`);
  } else if (ports) say(`Note: ${stack}.env already exists; --ports was not applied.`);

  const localFile = path.join(root, ".env.local");
  let local: Record<string, string> = {};
  // parseEnv quotes the bad line in its error; a line of .env.local may hold a secret, so say less.
  try { if (existsSync(localFile)) local = parseEnv(readFileSync(localFile, "utf8")); } catch { throw new Error(".env.local has a line that is not NAME=value"); }
  const settings = mergeProviderSettings(local, parseEnv(readFileSync(stackFile, "utf8")));
  const summary = providerSummary(settings);
  const realSignIn = realPhonesAllowed(settings);
  const env = { ...process.env, ...settings };

  const wardFile = path.join(here, "..", "ward.local.json");
  const ownWard = existsSync(wardFile);
  const wardText = ownWard ? readFileSync(wardFile, "utf8") : null;
  const wardInput = wardText === null ? SEED_DEFAULTS : wardInputFrom(wardText);
  const meetinghouse = wardText === null ? null : wardMeetinghouseFrom(wardText);
  // The sample leader's pretend number can never receive a real code, so real sign-in needs a real ward file.
  if (realSignIn && !ownWard) {
    throw new Error("real sign-in codes are on (OTP_PROVIDER) but there is no infra/local/ward.local.json; create it (docs/setup/README.md) or switch OTP_PROVIDER back to local");
  }

  // Real sign-in codes need a loopback listener, so only the database runs in Compose then.
  say(realSignIn ? "Starting the database (real sign-in codes: the app will run in this window)..." : "Starting the local stack (first run builds images and can take several minutes)...");
  runNode("infra/local/src/stack.ts", realSignIn ? ["up", stack, "--services", "postgres,migrate"] : ["up", stack], env);
  if (realSignIn) {
    // After an earlier mock run the Compose app containers still hold the web, API and sink ports.
    // Stop them (stop only: nothing is removed, the database keeps running) so the host processes can bind.
    const stopped = spawnSync("docker", ["compose", "-p", stack, "--env-file", stackFile, "-f", path.join(here, "..", "compose.yaml"), "stop", "web", "api", "worker", "sink"],
      { env: { ...env, SEATS_OWNER_ROOT: path.resolve(here, "..") }, stdio: "inherit", windowsHide: true });
    if (stopped.error || stopped.status !== 0) throw new Error("could not stop the stack's app containers before starting the host processes");
  }

  const target = stackTarget(stack);
  const ward = await ensureWard(target.ownerUrl, wardInput, settings, meetinghouse);
  say("");
  say(`Seats is ${realSignIn ? "starting" : "running"}: ${target.webOrigin}/?community=${ward.wardId}`);
  say(`Ward: ${ownWard ? "from infra/local/ward.local.json" : "the fictional sample ward"} (${ward.created ? "created now" : "already in the database, left unchanged"}).`);
  if (ward.meetinghouseNote !== null) say(ward.meetinghouseNote);
  if (!ownWard && !realSignIn) say(`Sample leader signs in with ${SEED_DEFAULTS.leaderPhone}; the code appears in the fake inbox at ${target.sinkOrigin}/messages`);
  say(summary.allMock ? "Providers: all mock. Nothing real is sent." : "Providers:");
  for (const line of summary.lines) say(line);
  // With real sign-in the app runs in this window; stack down only stops the database container.
  say(realSignIn
    ? `Stop with: Ctrl+C in this window, then pnpm stack down ${stack} to stop the database (keeps its data)`
    : `Stop with: pnpm stack down ${stack}   (keeps the database)`);

  if (realSignIn) {
    runNode(path.join(root, "apps", "web", "node_modules", "vite", "bin", "vite.js"), ["build"], env, path.join(root, "apps", "web"));
    say("Starting sink, API and web on 127.0.0.1. Press Ctrl+C to stop them.");
    runNode("infra/local/src/host-stack.ts", [stack], env);
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`local:start: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  });
}
