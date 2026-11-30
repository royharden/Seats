/**
 * Test-only API harness for the people, consent and auth route plugins (never imported by
 * production code). Builds the production app (buildApp) on the harness database and signs people
 * in the way a browser does: `/v1/account-entry/start`, then `/v1/account-entry/verify`, keeping
 * the HTTP-only session cookie. Only the external one-time-code provider is a test double; see
 * `bootstrap/test-entry.ts`. Requests carry a same-site Origin and the ward header.
 */
import type { FastifyInstance } from "fastify";
import type { Clock } from "@seats/shared";
import { createTestEntry } from "../../bootstrap/test-entry.ts";
import { buildApp } from "../../bootstrap/routes.ts";
import type { Harness } from "@seats/people/test-harness";
import { WARD_HEADER } from "./http.ts";

export const HOST = "127.0.0.1:3211";
export const ORIGIN = `http://${HOST}`;
const SECRET = "seats-d02-test-only-auth-secret-0123456789";

export interface Session {
  cookie: string;
  /** The ward this session's requests name in x-seats-ward; null sends no ward header. */
  ward: string | null;
}

export interface Reply {
  status: number;
  cache: string | undefined;
  body: Record<string, unknown>;
  raw: string;
}

export interface TestApp {
  app: FastifyInstance;
  /** The last one-time code sent to a phone. */
  codes: Map<string, string>;
  signIn(phone: string, ward?: string | null): Promise<Session>;
  call(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    session: Session | null,
    payload?: object,
    headers?: Record<string, string | undefined>,
    /** The client's socket address as the server sees it (Fastify inject's remoteAddress). */
    remoteAddress?: string,
  ): Promise<Reply>;
  close(): Promise<void>;
}

export async function openTestApp(h: Harness, clock: Clock, mount?: (app: FastifyInstance) => void): Promise<TestApp> {
  const entry = createTestEntry({ pool: h.appPool, secret: SECRET, publicOrigin: ORIGIN });
  const { auth, sessionResolver, codes } = entry;
  // The production wiring: buildApp mounts every route plugin and applies the app's policies.
  const app = await buildApp({ pool: h.appPool, clock, auth, sessionResolver, entry: entry.entry, publicOrigin: ORIGIN, requiredMigrations: [] });
  mount?.(app);
  await app.ready();

  const csrfTokens = new Map<string, string>();
  const call: TestApp["call"] = async (method, url, session, payload, headers = {}, remoteAddress) => {
    const sent: Record<string, string> = { host: HOST, origin: ORIGIN };
    if (session) sent.cookie = session.cookie;
    if (session?.ward) sent[WARD_HEADER] = session.ward;
    // A signed-in write carries the session's CSRF token, as the web client sends it.
    const csrf = session ? csrfTokens.get(session.cookie) : undefined;
    if (csrf && method !== "GET") sent["x-seats-csrf"] = csrf;
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) delete sent[key];
      else sent[key] = value;
    }
    const response = await app.inject({ method, url, payload, headers: sent, ...(remoteAddress ? { remoteAddress } : {}) });
    let body: Record<string, unknown> = {};
    try {
      body = response.json() as Record<string, unknown>;
    } catch {
      body = {};
    }
    const cache = response.headers["cache-control"];
    return { status: response.statusCode, cache: typeof cache === "string" ? cache : undefined, body, raw: response.body };
  };

  const signIn: TestApp["signIn"] = async (phone, ward = null) => {
    const cookie = await entry.signIn(app, phone);
    const issued = await app.inject({ method: "GET", url: "/v1/auth/csrf", headers: { host: HOST, origin: ORIGIN, cookie } });
    if (issued.statusCode !== 200) throw new Error(`csrf ${phone}: ${issued.statusCode} ${issued.body}`);
    csrfTokens.set(cookie, (issued.json() as { csrfToken: string }).csrfToken);
    return { cookie, ward };
  };

  return { app, codes, signIn, call, close: () => app.close() };
}
