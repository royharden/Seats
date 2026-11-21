// Run one named node:test suite with a spec reporter on stdout and a JUnit reporter file, then
// write a summary whose counts are read back from that file (never from the exit code).
//   tsx infra/local/src/run-tests.ts <unit|db|isolation|ownership> [receipt-label]
// Output: infra/local/receipts/<label>/<suite>.junit.xml and <suite>.summary.json
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const seatsBts = path.resolve(here, "..", "..", "..");

export const SUITES: Record<string, readonly string[]> = {
  unit: [
    "packages/shared/src/fingerprint.test.ts",
    "packages/shared/src/config.test.ts",
    "infra/local/src/reservation.test.ts",
    "infra/local/src/boot.test.ts",
    "apps/web/src/features/driver/withdrawal-source.test.ts",
    "apps/web/src/features/driver/withdrawal-controller.test.ts",
    "apps/web/src/features/driver/withdrawal.test.tsx",
    "apps/web/src/features/driver/withdrawal-mount.test.ts",
    "apps/api/src/bootstrap/driver-ack-mount.test.ts",
    "apps/api/src/bootstrap/driver-ack-runtime.test.ts",
    "apps/api/src/bootstrap/driver-ack-currentness.test.ts",
  ],
  db: ["packages/db/test/foundation.test.ts", "packages/db/test/migration.test.ts", "packages/db/test/outbox.test.ts", "packages/db/test/people-migration.test.ts", "packages/db/test/api-wiring.test.ts"],
  isolation: ["infra/local/src/isolation.test.ts"],
  ownership: ["infra/local/src/ownership.test.ts"],
};

export interface JunitCounts {
  tests: number;
  failures: number;
  skipped: number;
  passed: number;
}

export function countJunit(xml: string): JunitCounts {
  const cases = xml.match(/<testcase\b[^>]*?(\/>|>[\s\S]*?<\/testcase>)/g) ?? [];
  let failures = 0;
  let skipped = 0;
  for (const block of cases) {
    if (/<failure\b/.test(block) || /<error\b/.test(block)) {
      failures += 1;
    } else if (/<skipped\b/.test(block)) {
      skipped += 1;
    }
  }
  return { tests: cases.length, failures, skipped, passed: cases.length - failures - skipped };
}

const entry = process.argv[1];
if (entry && entry.endsWith("run-tests.ts")) {
  const suite = process.argv[2] ?? "";
  const files = SUITES[suite];
  if (!files) {
    throw new Error(`unknown suite ${suite}; use ${Object.keys(SUITES).join(", ")}`);
  }
  const label = process.argv[3] ?? "latest";
  const outDir = path.join(seatsBts, "infra", "local", "receipts", label);
  await mkdir(outDir, { recursive: true });
  const junit = path.join(outDir, `${suite}.junit.xml`);
  const args = [
    "--import",
    "tsx",
    "--test",
    ...(suite === "unit" ? ["--experimental-test-module-mocks"] : []),
    "--test-concurrency=1",
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=junit",
    `--test-reporter-destination=${junit}`,
    ...files,
  ];
  const started = new Date().toISOString();
  const result = spawnSync(process.execPath, args, { cwd: seatsBts, stdio: "inherit", windowsHide: true });
  const xml = await readFile(junit, "utf8");
  const counts = countJunit(xml);
  const summary = {
    suite,
    files,
    command: `node ${args.join(" ")}`,
    cwd: seatsBts,
    node: process.version,
    started_at: started,
    finished_at: new Date().toISOString(),
    exit_code: result.status,
    reporter_file: path.relative(seatsBts, junit).split(path.sep).join("/"),
    reporter_sha256: createHash("sha256").update(xml).digest("hex"),
    counts,
  };
  await writeFile(path.join(outDir, `${suite}.summary.json`), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ suite, exit_code: result.status, counts })}\n`);
  if (counts.tests === 0) {
    process.stderr.write("zero tests collected: this is a finding, not a pass\n");
    process.exit(3);
  }
  process.exit(result.status ?? 1);
}
