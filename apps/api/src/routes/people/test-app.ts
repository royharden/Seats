/**
 * Test-only API harness for the WP-02 route plugins (never imported by production code). Builds D13's
 * server (buildServer + createAuth, read-only use) on the lead database, mounts the three WP-02 plugins
 * as integration will (card addition 008, `{ pool, clock, auth }`), and signs people in through the
 * foundation's real phone-code flow: `/v1/auth/phone-number/send-otp` to a capturing mock-delivery
 * sink, then `/verify`, keeping the HTTP-only session cookie (ruling decisions.T2-008). Requests carry
 * a same-site Origin and the ward header (ruling T2-009 item 4).
 * PLACEHOLDER seats-d02-api-wiring: the plugins are mounted here, not by D13's bootstrap.
 */
import type { FastifyInstance } from "fastify";
import type { Clock } from "@seats/shared";
import { createAuth } from "../../bootstrap/auth.ts";
import { buildServer } from "../../bootstrap/server.ts";
import type { Harness } from "../../../../../packages/domain/people/test/harness.ts";
import { registerAuthRoutes } from "../auth/index.ts";
import { registerConsentRoutes } from "../consent/index.ts";
import { WARD_HEADER } from "./http.ts";
import { registerPeopleRoutes } from "./index.ts";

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
  /** The last code the mock-delivery sink received for a phone. */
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
  const codes = new Map<string, string>();
  const auth = createAuth({
    pool: h.appPool,
    secret: SECRET,
    publicOrigin: ORIGIN,
    otp: { sendOtp: async (to, code) => void codes.set(to, code) },
    secureCookies: false,
  });
  const app = await buildServer({ pool: h.appPool, clock, auth, publicOrigin: ORIGIN, requiredMigrations: [] });
  registerPeopleRoutes(app, { pool: h.appPool, clock, auth });
  registerConsentRoutes(app, { pool: h.appPool, clock, auth });
  registerAuthRoutes(app, { pool: h.appPool, clock, auth });
  mount?.(app);
  await app.ready();

  const call: TestApp["call"] = async (method, url, session, payload, headers = {}, remoteAddress) => {
    const sent: Record<string, string> = { host: HOST, origin: ORIGIN };
    if (session) sent.cookie = session.cookie;
    if (session?.ward) sent[WARD_HEADER] = session.ward;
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
    const headers = { host: HOST, origin: ORIGIN, "content-type": "application/json" };
    const sent = await app.inject({ method: "POST", url: "/v1/auth/phone-number/send-otp", headers, payload: { phoneNumber: phone } });
    if (sent.statusCode !== 200) throw new Error(`send-otp ${phone}: ${sent.statusCode} ${sent.body}`);
    const verified = await app.inject({ method: "POST", url: "/v1/auth/phone-number/verify", headers, payload: { phoneNumber: phone, code: codes.get(phone) ?? "" } });
    const setCookie = verified.headers["set-cookie"];
    const cookie = (Array.isArray(setCookie) ? setCookie : [setCookie ?? ""]).map((value) => value.split(";")[0]).join("; ");
    if (verified.statusCode !== 200 || !/seats\.session_token=/.test(cookie)) throw new Error(`verify ${phone}: ${verified.statusCode} ${verified.body}`);
    return { cookie, ward };
  };

  return { app, codes, signIn, call, close: () => app.close() };
}
