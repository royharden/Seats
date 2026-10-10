import { readFile } from "node:fs/promises";
import net from "node:net";
import { D1_ASSIGNED, assertExactAssignment, parseEnv, reservationFromEnv } from "./reservation.ts";

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (open: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(400, () => finish(false));
  });
}

const envPath = process.argv[2];
if (!envPath) {
  throw new Error("env file required");
}
const reservation = reservationFromEnv(parseEnv(await readFile(envPath, "utf8")));
assertExactAssignment(reservation, D1_ASSIGNED);
for (const [name, port] of Object.entries(reservation.ports)) {
  if (await portOpen(port)) {
    process.stderr.write(`port ${name} ${port} is already in use\n`);
    process.exit(1);
  }
}
process.stdout.write(`${JSON.stringify({ ok: true, project: reservation.project, ports: reservation.ports })}\n`);
