// Runtime configuration boundary (build contract 04). Local stacks may use fixture values;
// production refuses any placeholder, loopback, fixture or known-foreign value, so a copied local
// config or a planning-document URL can never boot a live service. SEATS_ENV has no default: a
// deployment that omits it fails closed instead of skipping the production checks (review F5).

export type SeatsEnvironment = "local" | "test" | "production";

export interface RuntimeConfig {
  environment: SeatsEnvironment;
  databaseUrl: string;
  publicBaseUrl: string;
  authSecret: string;
}

export interface WorkerConfig {
  environment: SeatsEnvironment;
  databaseUrl: string;
  publicBaseUrl: string | null;
  sinkUrl: string | null;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /replace[-_ ]?(with|me)/i,
  /change[-_ ]?me/i,
  /placeholder/i,
  /fixture/i,
  /example\.(com|org|net)/i,
  /\.invalid\b/i,
  /\.test\b/i,
  /\bdNN\b/,
  /todo/i,
  /xxx/i,
  /<[^>]+>/,
];

// Hosts that must never receive Seats traffic (contract 04: "the known unrelated hostname from
// source notes"; product/sources/AGENT-BRIEF-Q.md 6Q31): a live site run by someone else, and the
// planning documents' invented placeholder. Compared on the normalized host name.
export const DENIED_PUBLIC_HOSTS: readonly string[] = ["seats.up.railway.app", "seats-rides.up.railway.app"];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "postgres", "host.docker.internal"]);

export function looksLikePlaceholder(value: string): boolean {
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(value));
}

function normalizedHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.+$/, "");
}

function environmentOf(env: Readonly<Record<string, string | undefined>>): SeatsEnvironment {
  const value = env.SEATS_ENV;
  if (value === undefined || value.trim() === "") {
    throw new ConfigError("SEATS_ENV is required (local, test or production); it has no default");
  }
  if (value !== "local" && value !== "test" && value !== "production") {
    throw new ConfigError(`SEATS_ENV ${value} is not local, test or production`);
  }
  return value;
}

function required(env: Readonly<Record<string, string | undefined>>, key: string): string {
  const value = env[key];
  if (value === undefined || value.trim() === "") {
    throw new ConfigError(`${key} is required`);
  }
  return value;
}

function parseUrl(key: string, value: string, protocols: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${key} is not a URL`);
  }
  if (!protocols.includes(url.protocol)) {
    throw new ConfigError(`${key} must use ${protocols.join(" or ")}`);
  }
  return url;
}

function rejectForProduction(key: string, value: string, url?: URL): void {
  if (looksLikePlaceholder(value)) {
    throw new ConfigError(`${key} contains a placeholder value`);
  }
  if (url) {
    const host = normalizedHost(url);
    if (LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost") || /^127\./.test(host)) {
      throw new ConfigError(`${key} points at a local host`);
    }
    if (DENIED_PUBLIC_HOSTS.includes(host)) {
      throw new ConfigError(`${key} host ${host} is denied: it is not a Seats deployment`);
    }
  }
}

// PUBLIC_BASE_URL: the one absolute-link base shared by app and worker. Mandatory in production,
// https only, never a placeholder, loopback or denied host.
function publicBaseUrl(env: Readonly<Record<string, string | undefined>>, environment: SeatsEnvironment, isRequired: boolean): string | null {
  const raw = env.PUBLIC_BASE_URL;
  if (raw === undefined || raw.trim() === "") {
    if (isRequired || environment === "production") throw new ConfigError("PUBLIC_BASE_URL is required");
    return null;
  }
  const url = parseUrl("PUBLIC_BASE_URL", raw, ["http:", "https:"]);
  if (environment === "production") {
    rejectForProduction("PUBLIC_BASE_URL", raw, url);
    if (url.protocol !== "https:") throw new ConfigError("PUBLIC_BASE_URL must use https in production");
  }
  return url.origin;
}

export function loadRuntimeConfig(env: Readonly<Record<string, string | undefined>>, databaseKey: string): RuntimeConfig {
  const environment = environmentOf(env);
  const databaseUrl = required(env, databaseKey);
  const authSecret = required(env, "AUTH_SECRET");
  const database = parseUrl(databaseKey, databaseUrl, ["postgres:", "postgresql:"]);
  const base = publicBaseUrl(env, environment, true)!;
  if (authSecret.length < 32) {
    throw new ConfigError("AUTH_SECRET must be at least 32 characters");
  }
  if (environment === "production") {
    rejectForProduction(databaseKey, databaseUrl, database);
    rejectForProduction("AUTH_SECRET", authSecret);
    if (decodeURIComponent(database.password) === "" || looksLikePlaceholder(decodeURIComponent(database.password))) {
      throw new ConfigError(`${databaseKey} password is missing or a placeholder`);
    }
  }
  return { environment, databaseUrl, publicBaseUrl: base, authSecret };
}

export function loadWorkerConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  const environment = environmentOf(env);
  const databaseUrl = required(env, "WORKER_DATABASE_URL");
  const database = parseUrl("WORKER_DATABASE_URL", databaseUrl, ["postgres:", "postgresql:"]);
  const base = publicBaseUrl(env, environment, false);
  const sinkUrl = env.SINK_URL ?? null;
  if (environment === "production") {
    rejectForProduction("WORKER_DATABASE_URL", databaseUrl, database);
    if (sinkUrl !== null) {
      throw new ConfigError("SINK_URL is a local mock-delivery sink and is refused in production");
    }
  }
  return { environment, databaseUrl, publicBaseUrl: base, sinkUrl };
}

// Outbound texts (P2). The sink is the default; Twilio runs only when SMS_PROVIDER=twilio and
// every value below is present and well-formed. Errors name the variable and never echo a value.
export type SmsConfig =
  | { provider: "sink" }
  | { provider: "twilio"; accountSid: string; authToken: string; messagingServiceSid: string;
      /** 64 hex characters: a locally generated key, never issued by Twilio. */
      submissionWitnessKey: string };

const SMS_TWILIO_SHAPES: readonly (readonly [string, RegExp, string])[] = [
  ["TWILIO_ACCOUNT_SID", /^AC[0-9a-fA-F]{32}$/, "must be AC followed by 32 hex characters"],
  ["TWILIO_AUTH_TOKEN", /^[\x21-\x7e]{1,4096}$/, "must not contain spaces or control characters"],
  ["TWILIO_MESSAGING_SERVICE_SID", /^MG[0-9a-fA-F]{32}$/, "must be MG followed by 32 hex characters"],
  ["SMS_SUBMISSION_WITNESS_KEY", /^[0-9a-f]{64}$/, "must be 64 lowercase hex characters"],
];

export function loadSmsConfig(env: Readonly<Record<string, string | undefined>>): SmsConfig {
  const provider = env.SMS_PROVIDER;
  if (provider === undefined || provider === "" || provider === "sink") return { provider: "sink" };
  if (provider !== "twilio") throw new ConfigError("SMS_PROVIDER must be sink or twilio");
  if (env.SEATS_ENV === "production") throw new ConfigError("SMS_PROVIDER=twilio is refused in production");
  for (const [key, shape, rule] of SMS_TWILIO_SHAPES) {
    const value = env[key];
    if (value === undefined || value === "") throw new ConfigError(`${key} is required when SMS_PROVIDER=twilio`);
    if (!shape.test(value)) throw new ConfigError(`${key} ${rule}`);
  }
  return { provider: "twilio", accountSid: env.TWILIO_ACCOUNT_SID!, authToken: env.TWILIO_AUTH_TOKEN!,
    messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID!, submissionWitnessKey: env.SMS_SUBMISSION_WITNESS_KEY! };
}
