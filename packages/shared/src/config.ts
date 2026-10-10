// Runtime configuration boundary. Local stacks may use fixture values; production refuses any
// placeholder, loopback or fixture value so a copied local config can never boot a live service.

export type SeatsEnvironment = "local" | "test" | "production";

export interface RuntimeConfig {
  environment: SeatsEnvironment;
  databaseUrl: string;
  publicOrigin: string;
  authSecret: string;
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

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "postgres", "host.docker.internal"]);

export function looksLikePlaceholder(value: string): boolean {
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(value));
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
    const host = url.hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost") || /^127\./.test(host)) {
      throw new ConfigError(`${key} points at a local host`);
    }
    if (url.port && !/^[0-9]+$/.test(url.port)) {
      throw new ConfigError(`${key} has an invalid port`);
    }
  }
}

export function loadRuntimeConfig(
  env: Readonly<Record<string, string | undefined>>,
  databaseKey: string,
): RuntimeConfig {
  const environment = (env.SEATS_ENV ?? "local") as SeatsEnvironment;
  if (!["local", "test", "production"].includes(environment)) {
    throw new ConfigError(`SEATS_ENV ${environment} is not local, test or production`);
  }
  const databaseUrl = required(env, databaseKey);
  const publicOrigin = required(env, "PUBLIC_ORIGIN");
  const authSecret = required(env, "AUTH_SECRET");
  const database = parseUrl(databaseKey, databaseUrl, ["postgres:", "postgresql:"]);
  const origin = parseUrl("PUBLIC_ORIGIN", publicOrigin, ["http:", "https:"]);
  if (authSecret.length < 32) {
    throw new ConfigError("AUTH_SECRET must be at least 32 characters");
  }
  if (environment === "production") {
    rejectForProduction(databaseKey, databaseUrl, database);
    rejectForProduction("PUBLIC_ORIGIN", publicOrigin, origin);
    rejectForProduction("AUTH_SECRET", authSecret);
    if (origin.protocol !== "https:") {
      throw new ConfigError("PUBLIC_ORIGIN must use https in production");
    }
    if (decodeURIComponent(database.password) === "" || looksLikePlaceholder(decodeURIComponent(database.password))) {
      throw new ConfigError(`${databaseKey} password is missing or a placeholder`);
    }
  }
  return { environment, databaseUrl, publicOrigin: origin.origin, authSecret };
}

// Worker configuration has no public origin or auth secret, but the same production refusals.
export function loadWorkerConfig(env: Readonly<Record<string, string | undefined>>): {
  environment: SeatsEnvironment;
  databaseUrl: string;
  sinkUrl: string | null;
} {
  const environment = (env.SEATS_ENV ?? "local") as SeatsEnvironment;
  if (!["local", "test", "production"].includes(environment)) {
    throw new ConfigError(`SEATS_ENV ${environment} is not local, test or production`);
  }
  const databaseUrl = required(env, "WORKER_DATABASE_URL");
  const database = parseUrl("WORKER_DATABASE_URL", databaseUrl, ["postgres:", "postgresql:"]);
  const sinkUrl = env.SINK_URL ?? null;
  if (environment === "production") {
    rejectForProduction("WORKER_DATABASE_URL", databaseUrl, database);
    if (sinkUrl !== null) {
      throw new ConfigError("SINK_URL is a local mock-delivery sink and is refused in production");
    }
  }
  return { environment, databaseUrl, sinkUrl };
}
