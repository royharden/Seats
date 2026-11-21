// Module resolve hook registered by ./register.mjs. See register.mjs for usage.
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Seats-Bts/ root = three levels above infra/local/test-alias/.
const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TSCONFIG = resolvePath(ROOT, "tsconfig.base.json");
const PREFIX = "@seats/";

function loadAliases() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(TSCONFIG, "utf8"));
  } catch (error) {
    throw new Error(`[test-alias] cannot read/parse ${TSCONFIG}: ${error.message}`);
  }
  const paths = parsed?.compilerOptions?.paths;
  if (!paths || typeof paths !== "object") throw new Error(`[test-alias] ${TSCONFIG} has no compilerOptions.paths`);
  const aliases = new Map();
  for (const [key, targets] of Object.entries(paths)) {
    if (!key.startsWith(PREFIX)) continue;
    // Only exact (non-wildcard) single-target mappings are supported; anything
    // else is refused rather than guessed.
    if (key.includes("*") || !Array.isArray(targets) || targets.length !== 1 || typeof targets[0] !== "string" || targets[0].includes("*")) {
      throw new Error(`[test-alias] unsupported paths entry ${JSON.stringify(key)} -> ${JSON.stringify(targets)}`);
    }
    const file = resolvePath(ROOT, targets[0]);
    if (!existsSync(file)) throw new Error(`[test-alias] ${key} maps to missing file ${file}`);
    aliases.set(key, pathToFileURL(file).href);
  }
  if (aliases.size === 0) throw new Error(`[test-alias] no ${PREFIX}* entries in ${TSCONFIG}`);
  // Exact subpath declared by packages/domain/people/package.json exports.
  // Resolve only; the harness is never evaluated by this hook.
  const harness = resolvePath(ROOT, "packages/domain/people/test/harness.ts");
  if (!existsSync(harness)) throw new Error(`[test-alias] @seats/people/test-harness maps to missing file ${harness}`);
  aliases.set("@seats/people/test-harness", pathToFileURL(harness).href);
  return aliases;
}

const ALIASES = loadAliases();

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith(PREFIX)) {
    const url = ALIASES.get(specifier);
    if (!url) {
      const error = new Error(`[test-alias] unknown workspace specifier '${specifier}' (not in exact alias map; known: ${[...ALIASES.keys()].join(", ")})`);
      error.code = "ERR_MODULE_NOT_FOUND";
      throw error;
    }
    return { url, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
