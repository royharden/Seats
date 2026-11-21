/** Neutral HTTP facade only. ROOT supplies the actual shared AuthContext, DB
 * rate gate and composeAccountEntry service; no backend or authority fallback.
 * Provider timing, actual rate keys and the mounted service remain ROOT work.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuthContext, SessionIdentity } from "../../platform/session.ts";

type EntryFlow = "signin" | "signup";
type StartInput = Readonly<{ flow: EntryFlow; phone: string }>;
type VerifyInput = Readonly<{ challengeId: string; code: string }>;

/** Structurally matches ROOT auth-composition-002. A verified result means the
 * service observed the persisted consumption ACK and confirmed COMMIT/release;
 * only that trusted service can take the library-owned committed cookies.
 */
export interface AccountEntryService {
  begin(input: StartInput): Promise<{ status: "code-requested"; challengeId: string } | null>;
  verify(input: VerifyInput): Promise<{
    outcome: "verified" | "unavailable" | "uncertain"; cookies: readonly string[];
  }>;
}

export type EntryRateInput = Readonly<{
  request: FastifyRequest; currentSession: Readonly<SessionIdentity> | null;
} & ({ kind: "begin"; flow: EntryFlow; phone: string }
  | { kind: "verify"; challengeId: string })>;

/** Required server-owned DB limiter. ROOT binds trusted origin/contact/principal
 * keys (verify resolves its challenge server-side). No code or client rate/auth
 * flags are passed as limiter authority. No in-memory/default allow path exists.
 */
export interface AccountEntryRateGate {
  consume(input: EntryRateInput): Promise<"allow" | "deny">;
}

export interface AccountEntryRouteDependencies {
  auth: Pick<AuthContext, "session" | "csrfAllows">;
  entry: AccountEntryService;
  rateGate: AccountEntryRateGate;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE = /^\+[1-9][0-9]{7,14}$/;
const CODE = /^[0-9]{6}$/;
const UNAVAILABLE = Object.freeze({ error: "entry_unavailable" });
const TERMINAL_ERROR_BODY = JSON.stringify(UNAVAILABLE);

function protect(reply: FastifyReply) {
  return reply.header("Cache-Control", "no-store, private").header("Pragma", "no-cache")
    .header("Expires", "0").header("Referrer-Policy", "no-referrer");
}

function refuse(reply: FastifyReply, status: number) {
  reply.removeHeader("set-cookie");
  return protect(reply).code(status).send(UNAVAILABLE);
}

function exactObject(body: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  return Object.keys(record).length === keys.length && keys.every(k => Object.hasOwn(record, k)) ? record : null;
}

// Capture only validated primitive values synchronously, before session/CSRF or
// any limiter/service await. Unknown DTO authority, policy and cookie keys fail.
function startInput(body: unknown): StartInput | null {
  const r = exactObject(body, ["flow", "phone"]);
  if (!r || (r.flow !== "signin" && r.flow !== "signup") || typeof r.phone !== "string" || !PHONE.test(r.phone)) return null;
  return Object.freeze({ flow: r.flow, phone: r.phone });
}

function verifyInput(body: unknown): VerifyInput | null {
  const r = exactObject(body, ["challengeId", "code"]);
  if (!r || typeof r.challengeId !== "string" || !UUID.test(r.challengeId) || typeof r.code !== "string" || !CODE.test(r.code)) return null;
  return Object.freeze({ challengeId: r.challengeId, code: r.code });
}

async function currentSession(deps: AccountEntryRouteDependencies, request: FastifyRequest) {
  if (typeof deps.auth?.session !== "function" || typeof deps.auth?.csrfAllows !== "function") throw new Error("Entry unavailable");
  const session = await deps.auth.session(request);
  const captured = session === null ? null : Object.freeze({ userId: session.userId, sessionId: session.sessionId });
  return { session: captured, csrf: deps.auth.csrfAllows(request, captured) };
}

function committedCookies(result: Awaited<ReturnType<AccountEntryService["verify"]>>): readonly string[] | null {
  if (result?.outcome !== "verified" || !Array.isArray(result.cookies) || result.cookies.length < 1 || result.cookies.length > 16) return null;
  const cookies: unknown[] = [...result.cookies];
  if (cookies.some(c => typeof c !== "string" || c.length === 0 || c.length > 8192 || /[\x00-\x1f\x7f]/.test(c))) return null;
  return Object.freeze(cookies as string[]);
}

/** Register only the two existing client endpoints. No listener, wildcard auth,
 * OTP shortcut, sign-out, membership or consent route is installed here.
 */
export function registerAccountEntryRoutes(app: FastifyInstance, deps: AccountEntryRouteDependencies): void {
  const options = {
    bodyLimit: 512,
    logLevel: "silent" as const,
    // Fastify's supported fallbackErrorHandler consults the ROUTE response
    // serializer even when onSend also failed while sending our neutral error.
    // Only failure classes have schemas; successful entry bodies stay unchanged.
    // Never inspect/serialize the fallback Error's message/code/details here.
    schema: { response: {
      "4xx": { type: "object", properties: { error: { type: "string" } }, required: ["error"], additionalProperties: false },
      "5xx": { type: "object", properties: { error: { type: "string" } }, required: ["error"], additionalProperties: false },
    } },
    serializerCompiler: () => () => TERMINAL_ERROR_BODY,
    onRequest: async (_request: FastifyRequest, reply: FastifyReply) => { protect(reply); },
    errorHandler: (error: { statusCode?: number }, _request: FastifyRequest, reply: FastifyReply) => {
      // Parser/size/serialization failures never serialize Fastify/SDK internals.
      return refuse(reply, error.statusCode === 413 ? 413 : 400);
    },
  };
  app.post("/v1/account-entry/start", options, async (request, reply) => {
    const input = startInput(request.body);
    if (!input) return refuse(reply, 422);
    let session: Readonly<SessionIdentity> | null;
    try {
      const resolved = await currentSession(deps, request);
      if (!resolved.csrf) return refuse(reply, 403);
      session = resolved.session;
    } catch { return refuse(reply, 503); }
    // This opaque neutral ID is deliberately not a fabricated stored challenge.
    // Missing/denied limiter, backend failure and unknown phone share this public
    // shape. No send/create/verification action is performed on these branches.
    const neutral = { status: "code-requested" as const, challengeId: randomUUID() };
    try {
      if (typeof deps.rateGate?.consume !== "function" || typeof deps.entry?.begin !== "function") return reply.send(neutral);
      const decision = await deps.rateGate.consume(Object.freeze({ kind: "begin", ...input, request, currentSession: session }));
      if (decision !== "allow") return reply.send(neutral);
      const result = await deps.entry.begin(input);
      if (result?.status === "code-requested" && typeof result.challengeId === "string" && UUID.test(result.challengeId)) {
        return reply.send({ status: "code-requested", challengeId: result.challengeId });
      }
    } catch { /* No private storage/provider/SDK distinction in the public body. */ }
    return reply.send(neutral);
  });
  app.post("/v1/account-entry/verify", options, async (request, reply) => {
    const input = verifyInput(request.body);
    if (!input) return refuse(reply, 422);
    try {
      const resolved = await currentSession(deps, request);
      if (!resolved.csrf) return refuse(reply, 403);
      if (typeof deps.rateGate?.consume !== "function" || typeof deps.entry?.verify !== "function") return refuse(reply, 400);
      const decision = await deps.rateGate.consume(Object.freeze({ kind: "verify", challengeId: input.challengeId,
        request, currentSession: resolved.session }));
      if (decision !== "allow") return refuse(reply, 400);
      const result = await deps.entry.verify(input);
      const cookies = committedCookies(result);
      if (!cookies) return refuse(reply, 400);
      return reply.header("Set-Cookie", [...cookies]).send({ status: "verified" });
    } catch { return refuse(reply, 400); }
  });
}
