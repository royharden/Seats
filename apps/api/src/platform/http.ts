// Response rules every route follows (card addition 012). The app applies them once at the root;
// a route plugin's own tests call applyResponsePolicies on their test instance to prove the plugin
// keeps them without the app around it.
//   - Cache-Control: no-store on responses reaching Fastify's hooks. Malformed URLs bypass
//     those hooks, so app construction must also use RESPONSE_ROUTER_OPTIONS below.
//   - A body the server cannot parse, or one that fails a schema, is a typed 422 before any
//     database work.
//   - An unexpected error is a neutral 500: no database, parser or stack text leaves the server.
import { SessionUnavailable } from "./canonical-session.ts";
import type { FastifyInstance, FastifyServerOptions } from "fastify";

export const INVALID = { error: "invalid_request" } as const;
export const INTERNAL = { error: "internal" } as const;
export const NOT_FOUND = { error: "not_found" } as const;

// find-my-way rejects malformed escapes before request/error/onSend hooks. Handle
// that raw Node response directly; never echo the private path or parser diagnosis.
export const RESPONSE_ROUTER_OPTIONS: NonNullable<FastifyServerOptions["routerOptions"]> = {
  onBadUrl(_path, _request, response) {
    response.statusCode = 422;
    response.setHeader("cache-control", "no-store");
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify(INVALID));
  },
};

export function applyResponsePolicies(app: FastifyInstance): void {
  // Route-local parser handlers must not turn canonical storage outages into 400.
  // Preserve their bounded 4xx serialization while applying the root 5xx policy.
  app.addHook("onRoute", route => {
    const local=route.errorHandler;
    if(!local)return;
    route.errorHandler=function(error,request,reply){
      if(error instanceof SessionUnavailable){reply.removeHeader("set-cookie");return reply.code(503).send({error:"unavailable"});}
      if(error.statusCode!==undefined && error.statusCode>=400 && error.statusCode<500) return local.call(this,error,request,reply);
      request.log.error("unhandled error");reply.removeHeader("set-cookie");return reply.code(500).send(INTERNAL);
    };
  });
  app.addHook("onSend", async (_request, reply, payload) => {
    if(reply.getHeader("cache-control")===undefined) reply.header("cache-control", "no-store");
    return payload;
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send(NOT_FOUND));
  applyErrorPolicy(app);
}

// The app-level error handler. A plugin that sets its own handler on the root app replaces this one
// (Fastify keeps the last), so the bootstrap applies it again after mounting the plugins.
export function applyErrorPolicy(app: FastifyInstance): void {
  app.setErrorHandler((error: { statusCode?: number }, request, reply) => {
    if(error instanceof SessionUnavailable) {reply.removeHeader("set-cookie");return reply.code(503).send({error:"unavailable"});}
    const status = error.statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      // Body parsing, content type and size failures: the client's request, typed and neutral.
      return reply.code(422).send(INVALID);
    }
    request.log.error("unhandled error");
    reply.removeHeader("set-cookie");
    return reply.code(500).send(INTERNAL);
  });
}

