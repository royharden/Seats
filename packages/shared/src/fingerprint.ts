import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export async function loadAllowlist(filePath: string): Promise<readonly string[]> {
  const text = await readFile(filePath, "utf8");
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function allowed(relativePosix: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => relativePosix === prefix || relativePosix.startsWith(prefix));
}

export async function candidateFingerprint(
  root: string,
  allowPrefixes: readonly string[],
): Promise<{ fingerprint: string; files: number }> {
  const files: string[] = [];
  async function walk(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (allowed(relative, allowPrefixes) || allowed(`${relative}/`, allowPrefixes)) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isFile()) {
        files.push(relative);
      }
    }
  }
  await walk(root);
  files.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const hash = createHash("sha256");
  for (const relative of files) {
    const bytes = await readFile(path.join(root, ...relative.split("/")));
    hash.update(relative);
    hash.update("\0");
    hash.update(bytes);
    hash.update("\0");
  }
  return { fingerprint: hash.digest("hex"), files: files.length };
}

export interface GitFingerprint {
  commit: string;
  tree: string;
  fingerprint: string;
  files: number;
  excluded: number;
  dirty: boolean;
}

function git(repo: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${result.status}: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

// Behavior-candidate fingerprint of a commit: every blob under `subdir` except the reviewed
// allowlist, keyed by path and Git object id. Independent of checkout line endings (H9), so two
// checkouts of the same commit agree. `dirty` reports uncommitted changes under `subdir`.
export function gitCandidateFingerprint(
  repo: string,
  commit: string,
  subdir: string,
  allowPrefixes: readonly string[],
): GitFingerprint {
  const resolved = git(repo, ["rev-parse", "--verify", `${commit}^{commit}`]).trim();
  const tree = git(repo, ["rev-parse", "--verify", `${resolved}^{tree}`]).trim();
  const prefix = subdir.endsWith("/") ? subdir : `${subdir}/`;
  const listing = git(repo, ["ls-tree", "-r", "-z", "--full-tree", resolved, "--", prefix]);
  const entries: [string, string][] = [];
  let excluded = 0;
  for (const record of listing.split("\0")) {
    if (!record) {
      continue;
    }
    const tab = record.indexOf("\t");
    const [, type, objectId] = record.slice(0, tab).split(" ");
    const fullPath = record.slice(tab + 1);
    if (type !== "blob" || !objectId) {
      continue;
    }
    const relative = fullPath.slice(prefix.length);
    if (allowed(relative, allowPrefixes)) {
      excluded += 1;
      continue;
    }
    entries.push([relative, objectId]);
  }
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const hash = createHash("sha256");
  for (const [relative, objectId] of entries) {
    hash.update(`${relative}\0${objectId}\n`);
  }
  const dirty = git(repo, ["status", "--porcelain", "--", `:(top)${prefix}`]).trim().length > 0;
  return { commit: resolved, tree, fingerprint: hash.digest("hex"), files: entries.length, excluded, dirty };
}
