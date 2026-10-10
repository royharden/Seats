// Response rules every route follows (card addition 012). The app applies them once at the root;
// a route plugin's own tests call applyResponsePolicies on their test instance to prove the plugin
// keeps them without the app around it.
//   - Cache-Control: no-store on every response, including 401, 404, 422 and 500 (one hook).
//   - A body the server cannot parse, or one that fails a schema, is a typed 422 before any
//     database work.
//   - An unexpected error is a neutral 500: no database, parser or stack text leaves the server.
import type { FastifyInstance } from "fastify";

export const INVALID = { error: "invalid_request" } as const;
export const INTERNAL = { error: "internal" } as const;
export const NOT_FOUND = { error: "not_found" } as const;

export function applyResponsePolicies(app: FastifyInstance): void {
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("cache-control", "no-store");
    return payload;
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send(NOT_FOUND));
  applyErrorPolicy(app);
}

// The app-level error handler. A plugin that sets its own handler on the root app replaces this one
// (Fastify keeps the last), so the bootstrap applies it again after mounting the plugins.
export function applyErrorPolicy(app: FastifyInstance): void {
  app.setErrorHandler((error: { statusCode?: number }, request, reply) => {
    const status = error.statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      // Body parsing, content type and size failures: the client's request, typed and neutral.
      return reply.code(422).send(INVALID);
    }
    request.log.error({ err: error }, "unhandled error");
    return reply.code(500).send(INTERNAL);
  });
}
