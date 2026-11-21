// No-install @seats/* alias loader for native Node test runs (T586U-001).
// Usage (from Seats-Bts/):
//   node --import ./infra/local/test-alias/register.mjs --test <file>
// Maps ONLY the exact @seats/* specifiers declared in tsconfig.base.json
// "compilerOptions.paths" to their real workspace sources. Every other bare
// specifier (npm packages such as fastify, pg, zod, drizzle-orm) falls through
// to Node's default resolver, so a missing npm dependency still fails loudly.
// Nothing is stubbed or downloaded, and global configuration is untouched.
import { register } from "node:module";

register("./hooks.mjs", import.meta.url);
