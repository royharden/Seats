// Pre-start check for one lead stack: registry valid, reservation owned, ports free.
//   tsx infra/local/src/check-lead.ts <name>
import { check } from "./stack.ts";

const name = process.argv[2];
if (!name) {
  throw new Error("environment name required, for example seats-d01");
}
const env = await check(name);
process.stdout.write(`${JSON.stringify({ ok: true, project: env.reservation.project, ports: env.reservation.ports })}\n`);
