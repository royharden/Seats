// Shared pieces of the RD-4 and RD-4b journey checks: the stack's env file, host processes for
// the real sink and the real worker entry, and the seeded committed publication.
// The seed is written by the database owner with session_replication_role=replica, so foreign
// keys and triggers are skipped on the seeded rows (allowed until RD-3 is merged).
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { isQuiet } from "../../../packages/sms/src/quiet.ts";

/** A ward zone that is (or is not) in quiet hours now and for the next 15 minutes, so a run
 * at any time of day exercises the path it means to. */
export function zoneWhereQuiet(quiet: boolean): string {
  const moments = [0, 15 * 60_000].map(ms => new Date(Date.now() + ms));
  const zone = ["America/New_York", "UTC", "Asia/Tokyo", "Europe/Berlin", "America/Los_Angeles", "Pacific/Auckland", "Asia/Kolkata"]
    .find(candidate => moments.every(at => isQuiet(at, candidate) === quiet));
  assert.ok(zone, "no candidate zone fits");
  return zone;
}
// pg-boss is a dependency of @seats/db, not of the workspace root; resolve it from there.
export interface Boss {
  start(): Promise<unknown>;
  send(name: string, data: object, options?: { retryLimit: number }): Promise<string | null>;
  stop(options: object): Promise<unknown>;
}
export async function loadPgBoss(): Promise<new (options: object) => Boss> {
  const resolved = createRequire(new URL("../../../packages/db/package.json", import.meta.url)).resolve("pg-boss");
  return (await import(pathToFileURL(resolved).href) as { PgBoss: new (options: object) => Boss }).PgBoss;
}

export interface Recipient { personId: string; phone: string; outboxId: string }
export interface Seed { tenantId: string; rider: Recipient; driver: Recipient; stopped: Recipient; ended: Recipient; outsiderPhones: string[] }
export interface SinkEntry { id: string; delivery: string; received_at?: string; message: Record<string, unknown> }

export const stack = process.env.SEATS_STACK;
export const skip = stack ? false : "SEATS_STACK is not set; this journey needs a stack database";
const here = path.dirname(fileURLToPath(import.meta.url));
export const root = path.resolve(here, "..", "..", "..");
export const WITNESS_KEY = "5ea75000000000000000000000000000000000000000000000000000000010ca"; // compose.yaml fixture

export async function stackEnv(): Promise<Record<string, string>> {
  const text = await readFile(path.join(here, "..", "environments", `${stack}.env`), "utf8");
  return Object.fromEntries(text.split(/\r?\n/).filter(line => /^[A-Z_]+=/.test(line))
    .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}
export async function sinkMessages(port: string): Promise<SinkEntry[]> {
  const response = await fetch(`http://127.0.0.1:${port}/messages`);
  assert.equal(response.status, 200);
  const body = await response.json() as { delivery: string; messages: SinkEntry[] };
  assert.equal(body.delivery, "mock");
  return body.messages;
}
export const to = (entries: SinkEntry[], phone: string) => entries.filter(entry => entry.message.to === phone);

export function host(script: string, env: Record<string, string>, lines: string[]): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", script], { cwd: root,
    // The @seats/* aliases come from this tsconfig. Name it, so a caller's own TSX_TSCONFIG_PATH or directory cannot change it.
    env: { ...process.env, TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json"), ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk: Buffer) => { lines.push(...chunk.toString("utf8").split(/\r?\n/).filter(Boolean)); });
  return child;
}
export async function until(what: string, check: () => boolean | Promise<boolean>, ms: number, lines: string[] = []): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await check()) return; await delay(500); }
  assert.fail(`${what} within ${ms} ms\n${lines.slice(-25).join("\n")}`);
}
export async function stop(child: ChildProcess | undefined): Promise<void> {
  // A child ended by a signal has exitCode null and signalCode set; its exit event has already fired.
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise(resolve => child.once("exit", resolve));
  child.kill();
  await gone;
}

/** The stack's sink and worker for a journey. Default: HOST PROCESSES started and stopped here
 * (the real sink.ts and the real worker entry, on the stack's claimed loopback ports).
 * With RD4_COMPOSE=1: the sink and worker CONTAINERS of a stack already brought up with
 * `stack.ts up <stack>`; the worker container is killed and started with docker compose, and
 * the worker reaches the sink through its loopback relay. Nothing is torn down at the end. */
export function stackProcesses(env: Record<string, string>) {
  const compose = process.env.RD4_COMPOSE === "1";
  const sinkPort = env.SINK_PORT!, publicBaseUrl = `http://127.0.0.1:${env.WEB_PORT}`;
  const workerUrl = `postgres://seats_worker:${env.WORKER_PASSWORD ?? "seats_worker_local_fixture"}@127.0.0.1:${env.POSTGRES_PORT}/${env.POSTGRES_DB}`;
  const sinkLog: string[] = [], workerLog: string[] = [];
  const started = (line: string) => line.includes('"event":"started"') && line.includes("messaging.dispatch");
  const run = promisify(execFile);
  const docker = (...args: string[]) => run("docker", ["compose", "-p", stack!, "--env-file", path.join(here, "..", "environments", `${stack}.env`),
    "-f", path.join(here, "..", "compose.yaml"), ...args], { env: { ...process.env, SEATS_OWNER_ROOT: path.join(here, "..") }, windowsHide: true });
  let sink: ChildProcess | undefined, worker: ChildProcess | undefined;
  return { compose, sinkPort, publicBaseUrl, workerUrl, workerLog,
    async logged(event: string, outboxId: string): Promise<boolean> {
      const lines = compose ? (await docker("logs", "--tail", "200", "worker")).stdout.split(/\r?\n/) : workerLog;
      return lines.some(line => line.includes(`"event":"${event}"`) && line.includes(outboxId));
    },
    async startSink(): Promise<void> {
      if (compose) {
        await until("compose sink answering", async () => { try { await sinkMessages(sinkPort); return true; } catch { return false; } }, 20_000);
        return;
      }
      sink = host("infra/local/src/sink.ts", { SINK_LABEL: stack!, SINK_LISTEN_HOST: "127.0.0.1", SINK_LISTEN_PORT: sinkPort }, sinkLog);
      await until("sink listening", () => sinkLog.some(line => line.includes('"service":"sink"')), 20_000, sinkLog);
    },
    async startWorker(): Promise<void> {
      if (compose) {
        const since = new Date(Date.now() - 1000).toISOString();
        await docker("start", "worker");
        await until("worker container started with messaging.dispatch subscribed", async () => {
          const logs = await run("docker", ["logs", "--since", since, `${stack}-worker-1`], { windowsHide: true });
          const lines = `${logs.stdout}\n${logs.stderr}`.split(/\r?\n/).filter(Boolean);
          workerLog.splice(0, workerLog.length, ...lines);
          return lines.some(started);
        }, 90_000, workerLog);
        return;
      }
      const from = workerLog.length;
      worker = host("apps/worker/src/main.ts", { SEATS_ENV: "local", WORKER_DATABASE_URL: workerUrl, PUBLIC_BASE_URL: publicBaseUrl,
        SINK_URL: `http://127.0.0.1:${sinkPort}`, LOCAL_PUBLICATION_WITNESS_KEY: WITNESS_KEY }, workerLog);
      // tsx compiles the worker on each start; on a loaded machine that alone has taken over 30 s.
      await until("worker started with messaging.dispatch subscribed", () => workerLog.slice(from).some(started), 90_000, workerLog);
    },
    /** No graceful stop in either mode. */
    async killWorker(): Promise<void> {
      if (compose) { await docker("kill", "worker").catch(() => undefined); return; }
      await stop(worker);
    },
    async stopAll(): Promise<void> {
      if (compose) return;
      await stop(worker);
      await stop(sink);
    },
  };
}
/** A committed publication, as the publication writer (packages/domain/dispatch/src/publication-sql.ts)
 * leaves it: one Sunday, one plan at revision 1, one outbound route, three riders on it, and four
 * messaging.dispatch outbox rows with their notices: the driver and each rider. Everyone is a
 * consenting member here; the test changes two of them afterwards. Fictional people, 202-555-01xx numbers. */
export async function seedPublication(db: pg.Client, publicBaseUrl: string, timezone: string,
  locales: Partial<Record<"driver" | "rider" | "stopped" | "ended", "en" | "es" | "pt-BR">> = {}): Promise<Seed> {
  const id = randomUUID;
  const ward = id(), otherWard = id(), occurrence = id(), plan = id(), proposal = id(), route = id(), command = id();
  const people = {
    leader: { id: id(), name: "Lena", phone: "+12025550140" },
    driver: { id: id(), name: "Dario", phone: "+12025550141" },
    rider: { id: id(), name: "Rosa", phone: "+12025550142" },
    stopped: { id: id(), name: "Stella", phone: "+12025550143" },
    ended: { id: id(), name: "Edgar", phone: "+12025550144" },
    outsider: { id: id(), name: "Otto", phone: "+12025550145" },
  };
  const stranger = { id: id(), name: "Xena", phone: "+12025550146" }; // member of another ward
  const riders = [people.rider, people.stopped, people.ended].map(person => ({ person, assignment: id(), request: id() }));
  const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
  await q("BEGIN");
  try {
    await q("SET LOCAL session_replication_role = replica");
    for (const [tenant, name] of [[ward, "RD-4 Notices Ward"], [otherWard, "RD-4 Other Ward"]]) {
      await q("INSERT INTO tenant(tenant_id,name,timezone) VALUES($1,$2,$3)", [tenant, name, timezone]);
      await q("INSERT INTO tenant_stream(tenant_id,version) VALUES($1,1)", [tenant]);
    }
    const members: [string, { id: string; name: string; phone: string }, string[], string][] = [
      ...Object.entries(people).map(([role, person]) =>
        [ward, person, role === "leader" ? ["member", "super-leader"] : ["member"], "given"] as [string, typeof person, string[], string]),
      [otherWard, stranger, ["member"], "given"],
    ];
    for (const [tenant, person, capabilities, consent] of members) {
      await q("INSERT INTO person(person_id,display_name,created_at) VALUES($1,$2,clock_timestamp())", [person.id, person.name]);
      await q(`INSERT INTO people_profile(tenant_id,person_id,given_name,sex,car_seat_need,account_state,message_language,created_by,created_at,revision)
        VALUES($1,$2,$3,'unspecified','none','claimed','en',$2,clock_timestamp(),1)`, [tenant, person.id, person.name]);
      await q("INSERT INTO membership(tenant_id,person_id,capabilities,revision) VALUES($1,$2,$3::text[],1)", [tenant, person.id, capabilities]);
      await q(`INSERT INTO contact_point(tenant_id,contact_id,person_id,kind,value,state,sign_in,added_by,created_at,verified_at,revision)
        VALUES($1,$2,$3,'phone',$4,'verified',true,$3,clock_timestamp(),clock_timestamp(),1)`, [tenant, id(), person.id, person.phone]);
      await q(`INSERT INTO text_consent(tenant_id,person_id,phone,state,route,recorded_by,recorded_at,revision)
        VALUES($1,$2,$3,$4,$5,$2,clock_timestamp(),1)`, [tenant, person.id, person.phone, consent, consent === "stopped" ? "stop" : "web"]);
    }
    // Next Sunday, in the ward's calendar.
    await q(`INSERT INTO occurrence(tenant_id,occurrence_id,series_id,local_date,start_local,venue,status,revision,input_version,progress_version,kind,publication_revision)
      VALUES($1,$2,$3,(current_date + ((7 - extract(isodow FROM current_date)::int) % 7 + 7))::date,'10:00','Riverside Chapel','scheduled',1,1,0,'sunday',1)`,
      [ward, occurrence, id()]);
    await q(`INSERT INTO dispatch_proposal(tenant_id,occurrence_id,proposal_id,tenant_version,input_version,progress_version,occurrence_revision,
        previous_plan_revision,policy_revision,config_revision,seed,candidate_fingerprint,result,publication_mode,created_at)
      VALUES($1,$2,$3,1,1,0,1,0,'rd4-seed','rd4-seed',1,'rd4-seed','{"unmet":[]}','weekly_automatic',clock_timestamp())`, [ward, occurrence, proposal]);
    await q(`INSERT INTO dispatch_plan(tenant_id,occurrence_id,plan_id,plan_revision,proposal_id,published_by,published_at)
      VALUES($1,$2,$3,1,$4,$5,clock_timestamp())`, [ward, occurrence, plan, proposal, people.leader.id]);
    await q(`INSERT INTO dispatch_route(tenant_id,occurrence_id,plan_id,route_id,offer_id,direction,driver_person_id,vehicle_id,
        driver_commitment_id,vehicle_commitment_id,candidate_id,added_minutes,timing_quality)
      VALUES($1,$2,$3,$4,$5,'outbound',$6,$7,$8,$9,'rd4-seed',6,'exact')`, [ward, occurrence, plan, route, id(), people.driver.id, id(), id(), id()]);
    for (const r of riders) {
      await q(`INSERT INTO dispatch_assignment_leg(tenant_id,assignment_id,occurrence_id,route_id,request_id,request_version,direction,pickup_snapshot_id,active)
        VALUES($1,$2,$3,$4,$5,1,'outbound',$6,true)`, [ward, r.assignment, occurrence, route, r.request, id()]);
      await q(`INSERT INTO dispatch_assignment_person(tenant_id,assignment_id,occurrence_id,request_id,direction,person_id,active)
        VALUES($1,$2,$3,$4,'outbound',$5,true)`, [ward, r.assignment, occurrence, r.request, r.person.id]);
    }
    const notice = async (recipient: { id: string }, audience: "driver" | "requester", about: typeof riders, params: Record<string, string>) => {
      const outbox = id(), template = audience === "driver" ? "driver-assignment.v1" : "rider-assignment.v1";
      const logicalKey = `${occurrence}/1/${recipient.id}/assignment/1`;
      const role = Object.entries(people).find(([, person]) => person.id === recipient.id)?.[0] as keyof typeof locales | undefined;
      const locale = (role && locales[role]) ?? "en";
      const subjects = about.map(r => r.person.id), assignments = about.map(r => r.assignment);
      const payload = { tenantId: ward, occurrenceId: occurrence, recipientAudience: audience, aboutPersonIds: subjects, displayedSubjectIds: subjects,
        assignmentIds: assignments, occurrenceRevision: "1", planRevision: "1", recipientPersonId: recipient.id, recipientKind: "member",
        contactRevision: "1", template, templateVersion: "1", params, logicalKey, purpose: "assignment", expiresAt: null, locale,
        consentRevision: "1", recipientAuthorityRevision: "1", planId: plan, outboxId: outbox, eventType: "dispatch.publication_notice",
        messagingPurpose: "messaging.dispatch", permittedPersonIds: [recipient.id] };
      await q(`INSERT INTO domain_outbox(tenant_id,outbox_id,command_id,intent,payload,created_at)
        VALUES($1,$2,$3,'messaging.dispatch',$4::jsonb,clock_timestamp())`, [ward, outbox, command, JSON.stringify(payload)]);
      await q(`INSERT INTO dispatch_publication_notice(tenant_id,occurrence_id,plan_id,outbox_id,logical_key,recipient_person_id,contact_revision,
          consent_revision,recipient_authority_revision,template,template_version,locale,purpose,params,expires_at,recipient_audience,occurrence_revision,change_class)
        VALUES($1,$2,$3,$4,$5,$6,'1','1','1',$7,'1',$10,'assignment',$8::jsonb,NULL,$9,1,NULL)`,
        [ward, occurrence, plan, outbox, logicalKey, recipient.id, template, JSON.stringify(params), audience, locale]);
      for (const person of subjects) await q("INSERT INTO dispatch_notice_subject(tenant_id,source_outbox_id,person_id) VALUES($1,$2,$3)", [ward, outbox, person]);
      for (const assignment of assignments) await q(`INSERT INTO dispatch_notice_assignment(tenant_id,source_outbox_id,assignment_id,route_id,plan_id,plan_revision)
        VALUES($1,$2,$3,$4,$5,1)`, [ward, outbox, assignment, route, plan]);
      return outbox;
    };
    const riderParams = { driverFirstName: people.driver.name, vehicle: "Blue Corolla", readyWindow: "9:10 AM - 9:20 AM", leg: "outbound" };
    const driverOutbox = await notice(people.driver, "driver", riders, {
      firstNames: JSON.stringify(riders.map(r => r.person.name)),
      stops: JSON.stringify(riders.map((r, i) => ({ label: r.person.name, time: `9:${10 + i * 5} AM` }))),
      signInUrl: new URL("/app", publicBaseUrl).href, leg: "outbound" });
    const [riderOutbox, stoppedOutbox, endedOutbox] = [await notice(people.rider, "requester", [riders[0]!], riderParams),
      await notice(people.stopped, "requester", [riders[1]!], riderParams), await notice(people.ended, "requester", [riders[2]!], riderParams)];
    await q("COMMIT");
    const recipient = (person: { id: string; phone: string }, outboxId: string) => ({ personId: person.id, phone: person.phone, outboxId });
    return { tenantId: ward, driver: recipient(people.driver, driverOutbox), rider: recipient(people.rider, riderOutbox!),
      stopped: recipient(people.stopped, stoppedOutbox!), ended: recipient(people.ended, endedOutbox!),
      outsiderPhones: [people.outsider.phone, people.leader.phone, stranger.phone] };
  } catch (error) {
    await q("ROLLBACK");
    throw error;
  }
}
