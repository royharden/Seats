// Runs a stack's sink, API and web as host processes on that stack's claimed loopback ports,
// against the stack's PostgreSQL container. No image build: use it when the NUC has no memory to
// spare for `stack.ts up`, or to iterate on source. The compose stack stays the reference shape.
//
//   node --import tsx infra/local/src/host-stack.ts <stack>          (after the web bundle is built)
//
// Before it: start and migrate the database (docs/RUNNING-LOCALLY.md), and build the web bundle
// once per change (`node node_modules/vite/bin/vite.js build` in apps/web). Everything binds to
// 127.0.0.1. One-time codes go to this stack's sink as mock messages for the fictional numbers
// +1 202 555 0100 to 0199, the same policy compose.yaml passes. Ctrl+C stops all three.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const stack = process.argv[2] ?? "";
if (!/^seats-[a-z0-9-]+$/.test(stack)) {
  process.stderr.write("usage: host-stack.ts <stack>\n");
  process.exit(2);
}
const values = new Map(
  readFileSync(path.join(here, "..", "environments", `${stack}.env`), "utf8")
    .split(/\r?\n/)
    .filter((line) => /^[A-Z_]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
);
const need = (key: string) => {
  const value = values.get(key);
  if (!value) throw new Error(`missing ${key} in ${stack}.env`);
  return value;
};
if (need("COMPOSE_PROJECT_NAME") !== stack) throw new Error(`env file is not stack ${stack}`);
const environment = values.get("SEATS_ENV") ?? "local";
if (environment !== "local" && environment !== "test") throw new Error("host-stack runs local or test environments only");
const web = need("WEB_PORT"), api = need("API_PORT"), sink = need("SINK_PORT");
if (new URL(need("APP_DATABASE_URL")).hostname !== "127.0.0.1") throw new Error("the stack database must be on 127.0.0.1");

const budget = { contact: { maximum: 30, windowMs: 60_000 }, origin: { maximum: 120, windowMs: 60_000 }, principal: { maximum: 30, windowMs: 60_000 } };
const policy = {
  mode: "local-mock",
  sinkURL: `http://127.0.0.1:${sink}/messages`,
  syntheticPhones: Array.from({ length: 100 }, (_unused, index) => `+120255501${String(index).padStart(2, "0")}`),
  capacity: 200, timeoutMs: 3000, maxAckBytes: 1024, expiresInMs: 300_000, maxAttempts: 5, claimTtlMs: 30_000,
  budgets: { "phone-start": budget, "phone-verify": budget, "email-start": budget, "email-verify": budget },
};
const shared = { ...process.env, SEATS_ENV: environment };
// With OTP_PROVIDER=twilio-verify in the env file, codes go through Twilio Verify to real US numbers
// instead of the sink (docs/setup/sign-in.md). SMS_WEBHOOK_PUBLIC_URL turns on the Twilio reply and
// status webhooks (docs/setup/texting-replies.md). These settings are passed to the API only.
const signIn = Object.fromEntries(["OTP_PROVIDER", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_VERIFY_SERVICE_SID", "SMS_WEBHOOK_PUBLIC_URL"]
  .flatMap((key) => (values.get(key) ? [[key, values.get(key)!]] : [])));
const services: Record<string, { script: string; env: Record<string, string> }> = {
  sink: { script: "infra/local/src/sink.ts", env: { SINK_LABEL: stack, SINK_LISTEN_HOST: "127.0.0.1", SINK_LISTEN_PORT: sink } },
  api: {
    script: "apps/api/src/bootstrap/main.ts",
    env: {
      API_HOST: "127.0.0.1", API_PORT: api, APP_DATABASE_URL: need("APP_DATABASE_URL"), AUTH_SECRET: need("AUTH_SECRET"),
      PUBLIC_BASE_URL: `http://127.0.0.1:${web}`, SINK_URL: `http://127.0.0.1:${sink}`, LOCAL_ENTRY_POLICY_JSON: JSON.stringify(policy),
      // Every browser of a journey comes from 127.0.0.1; the production default (5 an hour per origin) stays the default.
      LOCAL_JOIN_LIMIT_PER_ORIGIN: "60",
      // RD-3: the local compose publication profile is opt-in, as in compose.yaml: off unless the env file says LOCAL_PUBLICATION_PROFILE=local-compose.
      LOCAL_PUBLICATION_PROFILE: values.get("LOCAL_PUBLICATION_PROFILE") ?? "", LOCAL_PUBLICATION_OWNER_DATABASE_URL: need("DATABASE_URL"),
      ...signIn,
    },
  },
  web: { script: "infra/local/src/web-serve.ts", env: { WEB_LISTEN_HOST: "127.0.0.1", WEB_LISTEN_PORT: web, API_UPSTREAM: `http://127.0.0.1:${api}` } },
};
// P8: with SMS_PROVIDER=twilio the worker runs here too, so ride texts go out in the same
// loopback-only run as real sign-in (docs/setup/texting.md). Without it, nothing changes.
// local-start.ts passes .env.local settings in the environment, so look there as well as in the file.
if ((values.get("SMS_PROVIDER") || process.env.SMS_PROVIDER) === "twilio") {
  const texting = Object.fromEntries(["SMS_PROVIDER", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_MESSAGING_SERVICE_SID",
    "SMS_SUBMISSION_WITNESS_KEY", "SMS_WEBHOOK_PUBLIC_URL", "OTP_PROVIDER"].flatMap((key) => (values.get(key) ? [[key, values.get(key)!]] : [])));
  services.worker = { script: "apps/worker/src/main.ts", env: {
    WORKER_DATABASE_URL: need("WORKER_DATABASE_URL"), PUBLIC_BASE_URL: `http://127.0.0.1:${web}`, SINK_URL: `http://127.0.0.1:${sink}`, ...texting,
  } };
}

const children: ChildProcess[] = [];
let stopping = false;
function stop(code: number): void {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  process.exitCode = code;
}
for (const [name, service] of Object.entries(services)) {
  const child = spawn(process.execPath, ["--import", "tsx", service.script], { cwd: root, env: { ...shared, ...service.env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8");
    stream?.on("data", (text: string) => {
      for (const line of text.split(/\r?\n/)) if (line.trim()) process.stdout.write(`[${name}] ${line}\n`);
    });
  }
  child.on("exit", (code) => {
    if (!stopping) process.stdout.write(`[${name}] exited ${code}; stopping the others\n`);
    stop(code ?? 1);
  });
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
process.stdout.write(`${JSON.stringify({ stack, web: `http://127.0.0.1:${web}`, api: Number(api), sink: Number(sink), mode: "host-processes" })}\n`);
