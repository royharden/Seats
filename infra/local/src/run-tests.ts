// Run one named node:test suite with a spec reporter on stdout and a JUnit reporter file, then
// write a summary whose counts are read back from that file (never from the exit code).
//   tsx infra/local/src/run-tests.ts <unit|db|isolation|ownership|recovery-native|sf2-household> [receipt-label]
// Output: infra/local/receipts/<label>/<suite>.junit.xml and <suite>.summary.json
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const seatsBts = path.resolve(here, "..", "..", "..");

// Which test files exist and what each needs is read from the tree, not from a list that goes
// stale. A file needs PostgreSQL when its own text opens a database, through one of the shared test
// entry points or a pg client of its own; it then runs in `db` and never in `unit`. Two files start
// and stop whole stacks and run only in their own suites.
const TEST_ROOTS = ["apps", "packages", "evals", "infra/local/src", "infra/recovery"];
const NEEDS_DATABASE = /\b(openHarness|openTestApp|createScratchDatabase|readStackEnv)\b|new pg\.(Client|Pool)\(/;
const NEEDS_DATABASE_BY_NAME = /\.pg\.test\.ts$/;
const RUN_ONLY_WHEN_NAMED = [
  "packages/domain/people/test/household-persistence-sf2.test.ts", // verifies the separately provisioned SF2 profile
  "infra/recovery/windows-journal.test.ts", // owned Windows storage drill, requires SEATS_RECOVERY_NATIVE_TEST_CONFIG
  "infra/local/src/isolation.test.ts", // the `isolation` suite
  "infra/local/src/ownership.test.ts", // the `ownership` suite
];

export function discoverTests(root = seatsBts): { unit: string[]; db: string[] } {
  const unit: string[] = [];
  const db: string[] = [];
  const walk = (relative: string) => {
    for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "dist" && entry.name !== "receipts") walk(child);
      } else if (/\.test\.tsx?$/.test(entry.name) && !RUN_ONLY_WHEN_NAMED.includes(child)) {
        const needsDatabase = NEEDS_DATABASE_BY_NAME.test(child) || NEEDS_DATABASE.test(readFileSync(path.join(root, child), "utf8"));
        (needsDatabase ? db : unit).push(child);
      }
    }
  };
  for (const top of TEST_ROOTS) walk(top);
  return { unit: unit.sort(), db: db.sort() };
}

const discovered = discoverTests();
export const SUITES: Record<string, readonly string[]> = {
  "sf2-household": ["packages/domain/people/test/household-persistence-sf2.test.ts"],
  "recovery-native": ["infra/recovery/windows-journal.test.ts"],
  unit: discovered.unit,
  db: discovered.db,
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
  // A literal > is permitted inside a quoted XML attribute, including a test name.
  const cases = xml.match(/<testcase\b(?:[^"'<>/]|"[^"]*"|'[^']*')*(?:\/>|>[\s\S]*?<\/testcase>)/g) ?? [];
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

/** Node counts a parent test containing subtests, even when JUnit represents it as a suite. */
export function countNodeJunit(xml: string) {
  const footer = xml.match(/<!-- tests (\d+) -->\s*<!-- suites (\d+) -->\s*<!-- pass (\d+) -->\s*<!-- fail (\d+) -->\s*<!-- cancelled (\d+) -->\s*<!-- skipped (\d+) -->\s*<!-- todo (\d+) -->\s*<!-- duration_ms [\d.]+ -->\s*<\/testsuites>\s*$/);
  if (!footer) throw new Error("Incomplete Node JUnit report");
  const [tests, suites, passed, failures, cancelled, skipped, todo] = footer.slice(1).map(Number) as
    [number, number, number, number, number, number, number];
  if (tests !== passed + failures + cancelled + skipped + todo || countJunit(xml).tests > tests) {
    throw new Error("Inconsistent Node JUnit counts");
  }
  return { tests, suites, passed, failures, cancelled, skipped, todo };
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
    "--experimental-test-module-mocks",
    // Database files share one PostgreSQL and fixed scratch names, so they run one at a time.
    `--test-concurrency=${suite === "unit" ? 8 : 1}`,
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=junit",
    `--test-reporter-destination=${junit}`,
    ...files,
  ];
  const started = new Date().toISOString();
  await rm(junit, { force: true });
  await rm(path.join(outDir, `${suite}.summary.json`), { force: true });
  const result = spawnSync(process.execPath, args, { cwd: seatsBts, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  const xml = await readFile(junit, "utf8");
  const counts = countNodeJunit(xml);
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
