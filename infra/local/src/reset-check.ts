import { assertResetTarget, D1_ASSIGNED } from "./reservation.ts";

const requested = process.argv[2] ?? "";
assertResetTarget(requested, D1_ASSIGNED);
process.stdout.write(`${JSON.stringify({ ok: true, project: requested })}\n`);
