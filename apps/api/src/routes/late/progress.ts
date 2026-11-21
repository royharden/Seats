import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { commandEnvelopeSchema } from "@seats/shared";
import { ProgressAccessDenied, type ProgressActions } from "../../bootstrap/progress-runtime.ts";

const integer = z.number().int().nonnegative().max(2147483646);
const person = { stopPosition: integer, personId: z.string().uuid().toLowerCase() };
const stop = { stopPosition: integer };
const actionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("arrived"), ...stop }).strict(),
  z.object({ kind: z.literal("departed"), ...stop }).strict(),
  z.object({ kind: z.literal("boarded"), ...person }).strict(),
  z.object({ kind: z.literal("not_here"), ...person }).strict(),
  z.object({ kind: z.literal("not_boarded"), ...person }).strict(),
  z.object({ kind: z.literal("alighted"), ...person }).strict(),
]);
const direction = z.enum(["outbound", "return"]);
const paramsSchema = z.object({ occurrenceId: z.string().uuid().toLowerCase(), assignmentId: z.string().uuid().toLowerCase() }).strict();
const payloadSchema = z.object({ direction, occurrence_revision: integer.min(1), input_version: integer,
  progress_version: integer, plan_revision: integer.min(1), action: actionSchema }).strict();
const safe = (handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
  async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    try { return await handler(request, reply); }
    catch (error) {
      if (error instanceof ProgressAccessDenied) return reply.code(error.statusCode).send({ family: "forbidden" });
      // Lost COMMIT is unknown, never success or an automatic retry/new ID.
      return reply.code(503).send({ family: "temporarily_unavailable" });
    }
  };
const path = "/v1/late/occurrences/:occurrenceId/assignments/:assignmentId/progress";
const boundary = {
  // onRequest runs before content parsing; handler-only headers miss parser
  // errors. Keep this scoped to these two routes, never a global app hook.
  async onRequest(_request: FastifyRequest, reply: FastifyReply) { reply.header("Cache-Control", "no-store"); },
  errorHandler(error: Error & { statusCode?: number }, _request: FastifyRequest, reply: FastifyReply) {
    const status = error.statusCode;
    return reply.header("Cache-Control", "no-store")
      .code(typeof status === "number" && status >= 400 && status < 500 ? status : 503)
      .send(typeof status === "number" && status >= 400 && status < 500 ? { error: "invalid_request" } : { family: "temporarily_unavailable" });
  },
};

/** Unmounted route registration. The canonical composition must supply actions
 * made with its existing pool/AuthContext; no raw auth or Tx is accepted here. */
export function registerProgressRoutes(app: FastifyInstance, actions: ProgressActions): void {
  app.post(path, boundary, safe(async (request, reply) => {
    // Capture all untrusted selectors before authority preflight can await.
    const params = paramsSchema.safeParse(structuredClone(request.params));
    const envelope = commandEnvelopeSchema.safeParse(structuredClone(request.body));
    const payload = payloadSchema.safeParse(envelope.success ? envelope.data.payload : undefined);
    if (!params.success || !envelope.success || !payload.success) return reply.code(422).send({ error: "invalid_request" });
    const e = envelope.data, p = payload.data;
    const result = await actions.record(request, {
      tenantId: e.tenant_context.toLowerCase(), occurrenceId: params.data.occurrenceId, expectedTenantVersion: e.expected_version,
      command: { commandId: e.command_id.toLowerCase(), assignmentId: params.data.assignmentId, direction: p.direction,
        expectedOccurrenceRevision: p.occurrence_revision, expectedInputVersion: p.input_version,
        expectedProgressVersion: p.progress_version, expectedPlanRevision: p.plan_revision, action: p.action },
    });
    const status = result.code === "recorded" ? (result.replay ? 200 : 201) : result.code === "forbidden" ? 403
      : result.code === "invalid" ? 422 : 409;
    return reply.code(status).send({ ...result, family: result.code });
  }));
  app.get(path, boundary, safe(async (request, reply) => {
    const params = paramsSchema.safeParse(structuredClone(request.params));
    const query = z.object({ direction }).strict().safeParse(structuredClone(request.query));
    const tenant = z.string().uuid().toLowerCase().safeParse(request.headers["x-seats-ward"]);
    if (!params.success || !query.success || !tenant.success) return reply.code(422).send({ error: "invalid_request" });
    const result = await actions.read(request, { tenantId: tenant.data, occurrenceId: params.data.occurrenceId,
      assignmentId: params.data.assignmentId, direction: query.data.direction });
    return result ? reply.send(result) : reply.code(403).send({ family: "forbidden" });
  }));
}
