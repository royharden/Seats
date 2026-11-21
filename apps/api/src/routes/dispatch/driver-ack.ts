import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { commandEnvelopeSchema } from "@seats/shared";
import { DriverAckAccessDenied, type DriverAckActions } from "../../bootstrap/driver-ack-runtime.ts";
const integer = z.number().int().nonnegative().max(2147483646), direction = z.enum(["outbound", "return"]);
const params = z.object({ occurrenceId: z.string().uuid().toLowerCase(), assignmentId: z.string().uuid().toLowerCase() }).strict();
const payload = z.object({ direction, occurrence_revision: integer.min(1), input_version: integer, plan_revision: integer.min(1) }).strict();
const path = "/v1/dispatch/occurrences/:occurrenceId/assignments/:assignmentId/ack";
const boundary = {
  async onRequest(_request: FastifyRequest, reply: FastifyReply) { reply.header("Cache-Control", "no-store"); },
  errorHandler(error: Error & { statusCode?: number }, _request: FastifyRequest, reply: FastifyReply) {
    const code = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 503;
    return reply.header("Cache-Control", "no-store").code(code).send({ family: code < 500 ? "invalid_request" : "temporarily_unavailable" });
  },
};
const safe = (work: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (request: FastifyRequest, reply: FastifyReply) => {
  try { return await work(request, reply); }
  catch (error) { return reply.code(error instanceof DriverAckAccessDenied ? error.statusCode : 503)
    .send({ family: error instanceof DriverAckAccessDenied ? "forbidden" : "temporarily_unavailable" }); }
};
export function registerDriverAckRoutes(app: FastifyInstance, actions: DriverAckActions) {
  app.get(path, boundary, safe(async (request, reply) => {
    const key = params.safeParse(structuredClone(request.params)), query = z.object({ direction }).strict().safeParse(structuredClone(request.query));
    const ward = z.string().uuid().toLowerCase().safeParse(request.headers["x-seats-ward"]);
    if (!key.success || !query.success || !ward.success) return reply.code(422).send({ family: "invalid_request" });
    const result = await actions.read(request, { tenantId: ward.data, occurrenceId: key.data.occurrenceId, assignmentId: key.data.assignmentId, direction: query.data.direction });
    return result ? reply.send(result) : reply.code(403).send({ family: "forbidden" });
  }));
  app.post(path, boundary, safe(async (request, reply) => {
    const key = params.safeParse(structuredClone(request.params)), envelope = commandEnvelopeSchema.strict().safeParse(structuredClone(request.body));
    const body = payload.safeParse(envelope.success ? envelope.data.payload : undefined);
    if (!key.success || !envelope.success || !body.success || !integer.safeParse(envelope.data.expected_version).success) return reply.code(422).send({ family: "invalid_request" });
    const result = await actions.record(request, { tenantId: envelope.data.tenant_context.toLowerCase(), occurrenceId: key.data.occurrenceId,
      command: { commandId: envelope.data.command_id.toLowerCase(), assignmentId: key.data.assignmentId, direction: body.data.direction,
        expectedTenantVersion: envelope.data.expected_version, expectedOccurrenceRevision: body.data.occurrence_revision,
        expectedInputVersion: body.data.input_version, expectedPlanRevision: body.data.plan_revision } });
    const code = result.code === "acknowledged" ? (result.replay || result.alreadyAcknowledged ? 200 : 201)
      : result.code === "forbidden" ? 403 : result.code === "invalid" ? 422 : 409;
    return reply.code(code).send({ ...result, family: result.code });
  }));
}
