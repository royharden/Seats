// Local backup and restore for a Seats stack's database (owner report B3).
//
//   pnpm local:backup [stack]
//       pg_dump -Fc of the running stack's database, through its own postgres container (no host
//       PostgreSQL tools needed), into SEATS_BACKUP_DIR or %LOCALAPPDATA%\Seats-Backups\<stack>\.
//       Writes seats-<UTC time>.dump plus seats-<UTC time>.roles.sql (the stack's database roles,
//       without passwords; pg_dump does not carry roles). Never overwrites, never deletes.
//
//   pnpm local:restore <file.dump> --into <new-stack> [--ports web,api,sink,postgres]
//       Restores into a NEW stack only: refuses a name whose env file or volume already exists,
//       a protected or recovery name, and a database that already has tables. Then runs the normal
//       migrate step (role passwords, any newer migrations) and starts the stack.
//
// docs/setup/backups.md is the owner's page. Nothing here reads or prints a provider setting.
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertNoOverlap, loadEnvironments, parseEnv, reservationFromEnv } from "./reservation.ts";
import { stackEnvFromTemplate } from "./local-start.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const environments = path.join(here, "..", "environments");
const DEFAULT_STACK = "seats-local";
// Ledger reservation SEATS/l1205-dl3-restore on this laptop; any free four ports work with --ports.
const DEFAULT_RESTORE_PORTS = { web: 20280, api: 20281, sink: 20282, postgres: 20283 } as const;
type Ports = Record<keyof typeof DEFAULT_RESTORE_PORTS, number>;

/** Recovery copies and retained qualification data: never a backup location or a restore target. */
export const PROTECTED_PATHS: readonly string[] = [
  "C:\\Users\\Roy Harden\\AppData\\Local\\Seats-Recovery",
  "C:\\Worktrees\\Seats\\recovery-20261205",
  ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "Seats-Recovery")] : []),
];
export const PROTECTED_VOLUMES: readonly string[] = ["seats-laptop-qualify-20261205-pg", "seats-laptop-ladder-20261205-pg", "seats-c1130-qualify-pg"];

const inside = (child: string, parent: string) => {
  const relative = path.relative(path.resolve(parent).toLowerCase(), path.resolve(child).toLowerCase());
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** A backup folder or dump file must be outside the repository and the recovery copies. */
export function assertSafeBackupPath(candidate: string, repoRoot: string): void {
  if (inside(candidate, repoRoot)) throw new Error(`refusing ${candidate}: backups must live outside the code folder`);
  for (const protectedPath of PROTECTED_PATHS) {
    if (inside(candidate, protectedPath)) throw new Error(`refusing ${candidate}: that is a protected recovery folder`);
  }
}

/** The restore target name alone: checked before anything is looked up, created or started. */
export function assertRestoreTargetName(into: string, sourceStack: string | undefined): void {
  if (!/^seats-[a-z0-9-]+$/.test(into)) throw new Error(`--into ${into} must look like seats-<letters, digits, dashes>`);
  if (PROTECTED_VOLUMES.includes(`${into}-pg`) || into.includes("recovery")) throw new Error(`refusing ${into}: a protected name`);
  if (into === DEFAULT_STACK || into === sourceStack) throw new Error(`refusing ${into}: restore never goes into a working stack; pick a new name`);
}

/** The superuser that owns the dump's objects, and the role script without its own CREATE/ALTER lines. */
export function rolesForTarget(rolesSql: string): { owner: string; sql: string } {
  const owners = [...rolesSql.matchAll(/^ALTER ROLE ([a-z_][a-z0-9_]*) WITH SUPERUSER\b/gm)].map((match) => match[1]!);
  if (owners.length !== 1) throw new Error("the roles file does not name exactly one owner role");
  const owner = owners[0]!;
  const own = new RegExp(`^(CREATE|ALTER) ROLE ${owner}( |;)`);
  return { owner, sql: rolesSql.split(/\r?\n/).filter((line) => !own.test(line)).join("\n") };
}

export function parseRestoreArgs(argv: readonly string[]): { file: string; into: string; ports: Ports } {
  const file = argv[0], at = argv.indexOf("--into"), into = at > 0 ? argv[at + 1] : undefined;
  if (!file || file.startsWith("--") || !into) throw new Error("usage: pnpm local:restore <file.dump> --into <new-stack> [--ports web,api,sink,postgres]");
  const p = argv.indexOf("--ports");
  if (p < 0) return { file, into, ports: { ...DEFAULT_RESTORE_PORTS } };
  const given: string[] = [];
  for (let index = p + 1; argv[index] !== undefined && !argv[index]!.startsWith("--"); index += 1) given.push(argv[index]!);
  const numbers = given.join(",").split(",").map(Number);
  if (numbers.length !== 4 || numbers.some((n) => !Number.isInteger(n) || n < 1024 || n > 65535)) throw new Error("--ports needs four numbers: web,api,sink,postgres");
  return { file, into, ports: { web: numbers[0]!, api: numbers[1]!, sink: numbers[2]!, postgres: numbers[3]! } };
}

function readStack(stack: string): Record<string, string> {
  if (!/^seats-[a-z0-9-]+$/.test(stack)) throw new Error(`refusing stack name ${stack}`);
  const file = path.join(environments, `${stack}.env`);
  if (!existsSync(file)) throw new Error(`no stack ${stack} in this checkout (infra/local/environments/${stack}.env)`);
  return parseEnv(readFileSync(file, "utf8"));
}

function postgresContainer(stack: string): string {
  const result = spawnSync("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${stack}`, "--filter", "label=com.docker.compose.service=postgres"], { encoding: "utf8", windowsHide: true });
  const id = result.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (result.status !== 0 || id.length !== 1) throw new Error(`the database of ${stack} is not running; start it with: pnpm local:start${stack === DEFAULT_STACK ? "" : ` ${stack}`}`);
  return id[0]!;
}

/** docker exec with bytes in and/or out: never through a shell or a string. */
function exec(args: readonly string[], io: { input?: string; output?: string; inputText?: string }): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", ...(io.input || io.inputText !== undefined ? ["-i"] : []), ...args], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    // An early exit (bad dump, --exit-on-error) closes stdin mid-stream; the exit code reports it.
    child.stdin.on("error", () => undefined);
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    let written: Promise<void> = Promise.resolve();
    if (io.output) {
      const sink = createWriteStream(io.output, { flags: "wx" });
      written = new Promise((done, fail) => { sink.on("finish", done); sink.on("error", fail); });
      child.stdout.pipe(sink);
    } else child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
    if (io.input) createReadStream(io.input).on("error", reject).pipe(child.stdin);
    else if (io.inputText !== undefined) child.stdin.end(io.inputText);
    else child.stdin.end();
    child.on("error", reject);
    child.on("close", (code) => { written.then(() => resolve({ code: code ?? 1, stdout, stderr }), reject); });
  });
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
const size = (bytes: number) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

async function backup(argv: readonly string[]): Promise<void> {
  const stack = argv[0] ?? DEFAULT_STACK;
  const env = readStack(stack), user = env.POSTGRES_USER!, database = env.POSTGRES_DB!;
  const folder = path.resolve(process.env.SEATS_BACKUP_DIR?.trim() || path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "Seats-Backups", stack));
  assertSafeBackupPath(folder, root);
  const container = postgresContainer(stack);
  mkdirSync(folder, { recursive: true });
  const base = path.join(folder, `seats-${stamp()}`), dump = `${base}.dump`, roles = `${base}.roles.sql`;
  const failed = (file: string, why: string): never => {
    if (existsSync(file)) renameSync(file, `${file}.failed`);
    throw new Error(`${why}; the incomplete file was kept as ${path.basename(file)}.failed`);
  };
  const dumped = await exec([container, "pg_dump", "-Fc", "-U", user, "-d", database], { output: dump });
  if (dumped.code !== 0) failed(dump, `pg_dump stopped with exit code ${dumped.code}: ${dumped.stderr.trim()}`);
  const listed = await exec([container, "pg_restore", "--list"], { input: dump });
  const entries = listed.stdout.split(/\r?\n/).filter((line) => line && !line.startsWith(";")).length;
  if (listed.code !== 0 || entries === 0) failed(dump, "the new backup could not be read back");
  const roleDump = await exec([container, "pg_dumpall", "--roles-only", "--no-role-passwords", "-U", user], { output: roles });
  if (roleDump.code !== 0) failed(roles, `pg_dumpall --roles-only stopped with exit code ${roleDump.code}`);
  rolesForTarget(readFileSync(roles, "utf8"));
  const count = readdirSync(folder).filter((name) => name.endsWith(".dump")).length;
  process.stdout.write(`Backup written: ${dump}\n  size ${size(statSync(dump).size)}, ${entries} items, checked readable\n  roles: ${path.basename(roles)}\n`);
  process.stdout.write(`${count} backup${count === 1 ? "" : "s"} in ${folder} (none are ever deleted by this command).\n`);
}

async function restore(argv: readonly string[]): Promise<void> {
  const { file, into, ports } = parseRestoreArgs(argv);
  const dump = path.resolve(file);
  const folderStack = path.basename(path.dirname(dump));
  // Refusals first: nothing below this block is created or started until all of them pass.
  assertRestoreTargetName(into, /^seats-[a-z0-9-]+$/.test(folderStack) ? folderStack : undefined);
  assertSafeBackupPath(dump, root);
  if (!dump.endsWith(".dump") || !existsSync(dump)) throw new Error(`no backup file at ${dump}`);
  const rolesFile = dump.replace(/\.dump$/, ".roles.sql");
  if (!existsSync(rolesFile)) throw new Error(`the roles file ${path.basename(rolesFile)} must sit beside the backup`);
  const { owner, sql } = rolesForTarget(readFileSync(rolesFile, "utf8"));
  const envFile = path.join(environments, `${into}.env`);
  if (existsSync(envFile)) throw new Error(`refusing ${into}: that stack already exists (infra/local/environments/${into}.env)`);
  const volume = spawnSync("docker", ["volume", "inspect", `${into}-pg`], { windowsHide: true, stdio: "ignore" });
  if (volume.error) throw new Error("Docker is not answering; start Docker Desktop and try again");
  if (volume.status === 0) throw new Error(`refusing ${into}: Docker volume ${into}-pg already exists`);

  const database = into.replace(/-/g, "_");
  const template = stackEnvFromTemplate(readFileSync(path.join(environments, "lead.template.env"), "utf8"), into, ports)
    .replace(`POSTGRES_USER=${database}`, `POSTGRES_USER=${owner}`).replaceAll(`postgres://${database}:`, `postgres://${owner}:`)
    .replace("# Created by pnpm local:start", `# Created by pnpm local:restore from ${path.basename(dump)}`);
  // Same port check stack.ts makes, but before the file exists, so a clash leaves nothing behind.
  const reservation = reservationFromEnv(parseEnv(template));
  for (const existing of await loadEnvironments(environments)) {
    try {
      assertNoOverlap(reservation, existing.reservation);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; nothing was created. Add --ports with four other numbers (web,api,sink,postgres)`);
    }
  }
  writeFileSync(envFile, template, { flag: "wx" });
  const say = (line: string) => process.stdout.write(`${line}\n`);
  const leftAsIs = (why: string): never => {
    throw new Error(`${why}\nThe new stack ${into} was left as it is for inspection (nothing removed). Stop it with: pnpm stack down ${into}`);
  };
  const stack = (args: readonly string[]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "infra/local/src/stack.ts", ...args], { cwd: root, stdio: "inherit", windowsHide: true });
    if (result.error || result.status !== 0) leftAsIs(`stack.ts ${args.join(" ")} did not finish`);
  };
  say(`Created infra/local/environments/${into}.env. Starting its empty database...`);
  stack(["up", into, "--services", "postgres"]);
  const container = postgresContainer(into);
  const tables = await exec([container, "psql", "-tA", "-U", owner, "-d", database, "-c", "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'"], {});
  if (tables.code !== 0 || tables.stdout.trim() !== "0") leftAsIs("the new database is not empty; refusing to restore over existing data");
  const rolesRun = await exec([container, "psql", "-v", "ON_ERROR_STOP=1", "-q", "-U", owner, "-d", "postgres"], { inputText: sql });
  if (rolesRun.code !== 0) leftAsIs(`creating the roles failed: ${rolesRun.stderr.trim()}`);
  say(`Roles created. Restoring ${path.basename(dump)}...`);
  const restored = await exec([container, "pg_restore", "--exit-on-error", "-U", owner, "-d", database], { input: dump });
  if (restored.code !== 0) leftAsIs(`pg_restore stopped with exit code ${restored.code}: ${restored.stderr.trim()}`);
  say("Restored. Starting the rest of the stack (migrate sets the role passwords and applies any newer migrations)...");
  stack(["up", into]);
  const wards = await exec([container, "psql", "-tA", "-U", owner, "-d", database, "-c", "SELECT count(*) FROM tenant"], {});
  say("");
  say(`Restore finished: ${into} at http://127.0.0.1:${ports.web}/  (${wards.stdout.trim()} ward${wards.stdout.trim() === "1" ? "" : "s"} in the restored database)`);
  say(`This is a separate copy; your working stack was not touched. Stop it with: pnpm stack down ${into}`);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  const [command, ...rest] = process.argv.slice(2);
  (command === "backup" ? backup(rest) : command === "restore" ? restore(rest) : Promise.reject(new Error("usage: local-backup.ts backup|restore ...")))
    .catch((error: unknown) => {
      process.stderr.write(`local:${command}: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(2);
    });
}
