// Print the behavior-candidate fingerprint of a commit (default HEAD) of the Seats-Bts tree.
//   tsx packages/shared/src/fingerprint-cli.ts [commit]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gitCandidateFingerprint, loadAllowlist } from "./fingerprint.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const seatsBts = path.resolve(here, "..", "..", "..");
const allow = await loadAllowlist(path.join(here, "..", "fingerprint.allow.txt"));
const result = gitCandidateFingerprint(seatsBts, process.argv[2] ?? "HEAD", "Seats-Bts", allow);
process.stdout.write(`${JSON.stringify(result)}\n`);
