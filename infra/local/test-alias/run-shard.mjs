// Sequential shard runner for the no-install alias loader (T586U-001).
// Usage (from Seats-Bts/):
//   node ./infra/local/test-alias/run-shard.mjs --list <file> --out <tsv> [--no-loader] [--timeout-ms N]
// <file> is either a plain list of test paths (one per line, relative to
// Seats-Bts/) or a TSV whose 4th column is the path (rows are filtered with
// --class <CLASS> on column 1, e.g. --class LOAD).
// Each file runs as its own `node [--import register.mjs] --test <file>` child,
// one at a time. Output classes:
//   PASS      tests ran, 0 failures
//   SKIPPED   all collected tests skipped; no test passed or failed
//   TODO      only todo/skipped tests collected, with at least one todo
//   NO-TESTS  exit 0 but no actual test registered, excluding synthetic file entries
//   FAIL      tests ran with failures (detail = first assertion/error line)
//   NOT-RUN   file could not load (detail = missing npm package / unsupported syntax / other load error)
//   TIMEOUT   child exceeded --timeout-ms
// NOT-RUN is never counted as passing. Nothing is installed or stubbed.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REGISTER = "./infra/local/test-alias/register.mjs";
// Default process isolation emits a per-file summary only for actual registered
// tests/suites. Keep spec diagnostics for load failures, and collect those exact
// structured counts rather than guessing whether a displayed name is a path.
const COUNTS_REPORTER = "data:text/javascript," + encodeURIComponent(`
export default async function* (source) {
  let counts = null;
  for await (const event of source) {
    if (event.type === "test:summary" && event.data.entryFile) counts = event.data.counts;
  }
  yield "\\n[test-shard-counts] " + JSON.stringify(counts) + "\\n";
}
`);

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
}
const listPath = arg("--list"), outPath = arg("--out"), only = arg("--class");
const useLoader = !process.argv.includes("--no-loader");
const timeout = Number(arg("--timeout-ms", "180000"));
if (!listPath || !outPath) {
  console.error("usage: run-shard.mjs --list <file> --out <tsv> [--class LOAD] [--no-loader] [--timeout-ms N]");
  process.exit(2);
}

const files = readFileSync(listPath, "utf8").split(/\r?\n/).filter(Boolean).flatMap(line => {
  const cols = line.split("\t");
  if (cols.length >= 4) return !only || cols[0] === only ? [cols[3].trim()] : [];
  return [line.trim()];
});

const firstMatch = (text, re) => re.exec(text)?.[0] ?? null;
function classify(result) {
  const out = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.error?.code === "ETIMEDOUT" || result.signal) return { cls: "TIMEOUT", pass: "", fail: "", detail: `timeout ${timeout}ms` };
  let pass = Number(/^ℹ pass (\d+)/m.exec(out)?.[1] ?? NaN), fail = Number(/^ℹ fail (\d+)/m.exec(out)?.[1] ?? NaN);
  const pkgMatch = /Cannot find package '([^']+)' imported from ([^\r\n]+)/.exec(out);
  const pkg = pkgMatch?.[1];
  const importer = pkgMatch ? pkgMatch[2].trim().replace(/\\/g, "/").replace(ROOT.replace(/\\/g, "/") + "/", "") : "";
  const alias = firstMatch(out, /\[test-alias\][^\r\n]*/);
  const syntax = firstMatch(out, /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX[^\r\n]*/);
  const missingModule = firstMatch(out, /Cannot find module '[^']+'/);
  const syntaxAt = syntax ? /^(?:file:\/\/\/)?([A-Za-z]:[\\/][^\r\n:]+\.tsx?):\d+/m.exec(out)?.[1]?.replace(/\\/g, "/").replace(ROOT.replace(/\\/g, "/") + "/", "") : "";
  const loadError = pkg ? `missing npm package '${pkg}' imported from ${importer}`
    : alias ?? (syntax ? `${syntax}${syntaxAt ? ` at ${syntaxAt}` : ""}` : missingModule);
  // A load failure is reported by node --test as one failed file-level test.
  if (loadError && pass === 0 && fail === 1) return { cls: "NOT-RUN", pass, fail, detail: loadError };
  // The reporter trailer follows test stdout; ignore marker-like logged text.
  const summary = [...out.matchAll(/^\[test-shard-counts\] (.+)$/gm)].at(-1);
  let counts;
  try {
    if (!summary) throw new Error("missing summary");
    counts = JSON.parse(summary[1]);
    if (counts !== null && !["tests", "passed", "failed", "skipped", "todo"].every(key => Number.isInteger(counts[key]) && counts[key] >= 0)) throw new Error("invalid counts");
  } catch {
    return { cls: "FAIL", pass, fail, detail: "missing or invalid structured test summary" };
  }
  // null denotes a synthetic file result, not a registered test. An error exit
  // still follows failure handling below; it must never become NO-TESTS.
  const tests = counts?.tests ?? 0;
  if (counts !== null) {
    pass = counts.passed;
    fail = counts.failed;
  }
  if (result.status === 0 && fail === 0 && tests === 0) return { cls: "NO-TESTS", pass: 0, fail: 0, detail: "no test registered" };
  const skipped = counts?.skipped ?? 0;
  const todo = counts?.todo ?? 0;
  if (result.status === 0 && tests > 0 && pass === 0 && fail === 0) {
    if (todo === 0 && skipped === tests) return { cls: "SKIPPED", pass, fail, detail: "all collected tests skipped" };
    if (todo > 0 && skipped + todo === tests) return { cls: "TODO", pass, fail, detail: "only todo/skipped tests collected" };
  }
  if (result.status === 0 && fail === 0) return { cls: "PASS", pass, fail, detail: "" };
  const tail = out.slice(Math.max(0, out.indexOf("failing tests:")));
  const first = firstMatch(tail, /(AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error)\b[^\r\n]*/) ?? `exit ${result.status}`;
  const name = /^✖ (?!failing tests)([^\r\n]*)/m.exec(tail)?.[1] ?? "";
  return { cls: "FAIL", pass, fail, detail: `${name} :: ${first}${loadError ? ` (also: ${loadError})` : ""}` };
}

const rows = ["class\tpass\tfail\tfile\tdetail"];
const counts = {};
for (const [i, file] of files.entries()) {
  const args = [...(useLoader ? ["--import", REGISTER] : []), "--test", "--test-reporter=spec", "--test-reporter-destination=stdout", `--test-reporter=${COUNTS_REPORTER}`, "--test-reporter-destination=stdout", file];
  const result = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });
  const c = classify(result);
  counts[c.cls] = (counts[c.cls] ?? 0) + 1;
  rows.push([c.cls, c.pass, c.fail, file, c.detail.replace(/\t/g, " ")].join("\t"));
  process.stdout.write(`[${i + 1}/${files.length}] ${c.cls} ${file}\n`);
}
writeFileSync(outPath, rows.join("\n") + "\n");
console.log(`loader=${useLoader} files=${files.length} ${JSON.stringify(counts)} -> ${outPath}`);
