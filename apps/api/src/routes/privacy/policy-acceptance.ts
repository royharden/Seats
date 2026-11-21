import type { FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { setTransactionContext } from "../../../../../packages/db/src/context.ts";
import { withTransaction } from "../../../../../packages/db/src/tx.ts";
import { currentAcceptance, EditionChanged, PolicyDenied, type Edition } from "../../../../../packages/domain/privacy/current-acceptance.ts";

const denied = { status: 403, body: { error: "unavailable" } } as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function policyAcceptanceRequest(pool: Pool, request: FastifyRequest) {
  try {
    const auth = request.server.seatsAuth;
    const identity = await auth.session(request);
    const ward = request.headers["x-seats-ward"];
    if (!identity || typeof ward !== "string" || !uuid.test(ward) || !auth.csrfAllows(request, identity)) return denied;
    let submission: Edition | null = null;
    if (request.method === "POST") {
      const body = request.body as Partial<Edition> | null;
      if (!body || Object.keys(body).sort().join(",") !== "digest,version"
        || typeof body.version !== "number" || !Number.isSafeInteger(body.version) || body.version < 1
        || typeof body.digest !== "string" || !/^[a-f0-9]{64}$/.test(body.digest)) return denied;
      submission = { version: body.version, digest: body.digest };
    } else if (request.method !== "GET") return denied;
    const tenantId = ward.toLowerCase();
    const result = await withTransaction(pool, async tx => {
      const current = await auth.currentSession(tx, request);
      if (!current || current.userId !== identity.userId || current.sessionId !== identity.sessionId) throw new PolicyDenied();
      return currentAcceptance(tx, current, tenantId, submission, async () => {
        const access = await auth.ward(tx, request, tenantId);
        if (!access.ok || access.actor.tenantId !== tenantId) return null;
        await setTransactionContext(tx, access.actor);
        return access.actor;
      });
    });
    return { status: 200, body: result };
  } catch (error) {
    if (error instanceof PolicyDenied) return denied;
    if (error instanceof EditionChanged) return { status: 409, body: { error: "edition-changed" } };
    return { status: 503, body: { error: "unavailable" } };
  }
}
