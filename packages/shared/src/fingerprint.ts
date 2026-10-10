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
