// Same-origin web entry for a local stack: serves the built apps/web bundle and proxies /v1 to the
// API container, so the browser talks to one origin as it will in the deployed shape.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "..", "..", "apps", "web", "dist");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
};

export function createWebServer(apiUpstream: URL, dist = DIST): http.Server {
  return http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://web.local");
    if (url.pathname === "/v1" || url.pathname.startsWith("/v1/")) {
      const upstream = http.request(
        {
          host: apiUpstream.hostname,
          port: apiUpstream.port,
          method: request.method,
          path: `${url.pathname}${url.search}`,
          // Preserve the browser-facing actual Host. Canonical CSRF compares it
          // with the configured public origin; upstream routing uses host/port above.
          headers: { ...request.headers },
        },
        (reply) => {
          response.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(response);
        },
      );
      upstream.on("error", () => {
        response.writeHead(502, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "api_unavailable" }));
      });
      request.pipe(upstream);
      return;
    }
    const relative = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
    let file = path.join(dist, relative);
    if (!file.startsWith(dist)) {
      response.writeHead(400);
      response.end();
      return;
    }
    const found = await stat(file).catch(() => null);
    if (!found || !found.isFile()) {
      file = path.join(dist, "index.html");
    }
    response.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(response);
  });
}

if (process.argv[1]?.endsWith("web-serve.ts")) {
  const upstream = new URL(process.env.API_UPSTREAM ?? "http://api:3201");
  // Containers keep 3200 on all interfaces; a process started on the host names its claimed loopback port.
  const port = Number(process.env.WEB_LISTEN_PORT ?? "3200"), host = process.env.WEB_LISTEN_HOST ?? "0.0.0.0";
  createWebServer(upstream).listen(port, host, () => {
    process.stdout.write(`${JSON.stringify({ service: "web", port, api: upstream.origin })}\n`);
  });
}
