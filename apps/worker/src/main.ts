const port = Number(process.env.SINK_PORT ?? "3202");
if ([3100, 3101, 3102, 5433].includes(port)) {
  throw new Error(`refusing sink port ${port}`);
}
process.stdout.write(`${JSON.stringify({ service: "worker", sinkPort: port, queue: "not-started" })}\n`);
setInterval(() => {
  process.stdout.write(`${JSON.stringify({ service: "worker", event: "idle" })}\n`);
}, 60_000);
