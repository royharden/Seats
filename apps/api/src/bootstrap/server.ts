import { applyFoundationCommand } from "@seats/commands";
import { authenticateSession, setTransactionContext, withTransaction } from "@seats/db";
import { commandEnvelopeSchema, type Clock } from "@seats/shared";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";

export async function buildServer(pool: Pool, clock: Clock): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.get("/health", async () => ({ ok: true, service: "api" }));
  app.post("/v1/commands", async (request, reply) => {
    const header = request.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    if (!token) {
      return reply.code(401).send({ family: "forbidden" });
    }
    const parsed = commandEnvelopeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_envelope" });
    }
    return withTransaction(pool, async (tx) => {
      const authorized = await authenticateSession(tx, token, clock);
      if (!authorized) {
        return { family: "forbidden" };
      }
      await setTransactionContext(tx, authorized);
      return applyFoundationCommand(tx, authorized, parsed.data, clock);
    });
  });
  return app;
}
