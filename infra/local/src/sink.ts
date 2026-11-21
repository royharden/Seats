// Isolated local message sink. Every record it holds is a mock delivery: nothing leaves the stack.
//   POST /messages  {channel, to, body, ...}  -> 201 {id}
//   GET  /messages                             -> {label, messages: [...]}
//   GET  /health
import { randomUUID } from "node:crypto";
import http from "node:http";

export interface SinkMessage {
  id: string;
  delivery: "mock";
  received_at: string;
  message: Record<string, unknown>;
}

const MAX_BODY = 64 * 1024;

export function createSink(label: string): http.Server {
  const messages: SinkMessage[] = [];
  return http.createServer((request, response) => {
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (request.method === "GET" && request.url === "/health") {
      send(200, { ok: true, service: "sink", label });
      return;
    }
    if (request.method === "GET" && request.url === "/messages") {
      send(200, { label, delivery: "mock", messages });
      return;
    }
    if (request.method === "POST" && request.url === "/messages") {
      const chunks: Buffer[] = [];
      let size = 0;
      request.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          send(400, { error: "invalid_json" });
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          send(400, { error: "object_required" });
          return;
        }
        const record: SinkMessage = {
          id: randomUUID(),
          delivery: "mock",
          received_at: new Date().toISOString(),
          message: parsed as Record<string, unknown>,
        };
        messages.push(record);
        send(201, { id: record.id, delivery: "mock" });
      });
      return;
    }
    send(404, { error: "not_found" });
  });
}

if (process.argv[1]?.endsWith("sink.ts")) {
  const label = process.env.SINK_LABEL ?? "unlabelled";
  // Containers keep 3202 on all interfaces; a process started on the host names its claimed loopback port.
  const port = Number(process.env.SINK_LISTEN_PORT ?? "3202"), host = process.env.SINK_LISTEN_HOST ?? "0.0.0.0";
  createSink(label).listen(port, host, () => {
    process.stdout.write(`${JSON.stringify({ service: "sink", label, port, delivery: "mock" })}\n`);
  });
}
