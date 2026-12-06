// Imports ONE ward outline (GeoJSON) into a local stack's database, for the leader's ward map.
// DISPLAY ONLY: the outline is drawn on the map and never decides membership, eligibility or
// placement. Running it again replaces the ward's outline.
//
//   node --import tsx infra/local/src/import-boundary.ts <stack> <file.geojson | file.kml>
//     [--ward-name "Riverside Ward"] [--source-note "from the stake clerk, 2026-12"]
//
// <stack> is an env-file stem under infra/local/environments, as for seed-ward.ts. The file must be
// a GeoJSON Polygon or MultiPolygon in WGS84 (bare geometry, a Feature, or a FeatureCollection with
// one feature), or a .kml file whose polygons are used (everything else in it is ignored); at most
// 1 MB and 10,000 points. --ward-name is needed only when the database holds
// more than one ward. Prints one JSON line on success. Exit 0: imported. Exit 2: not imported, for
// any reason (bad usage, unreadable or invalid file, unknown ward, database unreachable); the reason
// is on stderr and nothing is written.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { BOUNDARY_MAX_BYTES, parseWardBoundaryFile, type WardOutline } from "../../../packages/geo/src/boundary.ts";
import { stackTarget } from "./seed-ward.ts";

export interface ImportArgs { stack: string; file: string; wardName: string | null; sourceNote: string | null }

export function parseImportArgs(argv: readonly string[]): ImportArgs {
  const [stack, file, ...rest] = argv;
  if (!stack || !file || stack.startsWith("--") || file.startsWith("--")) {
    throw new Error('usage: import-boundary.ts <stack> <file.geojson> [--ward-name "..."] [--source-note "..."]');
  }
  const args: ImportArgs = { stack, file, wardName: null, sourceNote: null };
  for (let index = 0; index < rest.length; index += 2) {
    const value = rest[index + 1];
    if (value === undefined || (rest[index] !== "--ward-name" && rest[index] !== "--source-note")) throw new Error(`unknown or incomplete option ${rest[index]}`);
    if (rest[index] === "--ward-name") args.wardName = value; else args.sourceNote = value;
  }
  return args;
}

/** Reads and validates the file. Throws with the specific reason; touches no database. */
export function readBoundaryFile(file: string): { outline: WardOutline; polygons: number; vertices: number } {
  let size: number;
  try { size = statSync(file).size; } catch { throw new Error(`cannot read boundary file ${file}`); }
  if (size > BOUNDARY_MAX_BYTES) throw new Error(`The file is too large: ${size} bytes (the limit is ${BOUNDARY_MAX_BYTES} bytes, 1 MB). Simplify the outline and try again.`);
  const parsed = parseWardBoundaryFile(file, readFileSync(file, "utf8").replace(/^﻿/, ""));
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed;
}

export async function importBoundary(ownerUrl: string, outline: WardOutline, wardName: string | null, sourceNote: string | null): Promise<{ wardId: string; wardName: string }> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const wards = (await client.query<{ tenant_id: string; name: string }>(
      "SELECT tenant_id::text, name FROM tenant WHERE $1::text IS NULL OR name = $1 ORDER BY name", [wardName])).rows;
    if (wards.length === 0) throw new Error(wardName ? `no ward named ${wardName} in this database` : "this database has no ward yet; run seed-ward.ts first");
    if (wards.length > 1) throw new Error(`this database holds ${wards.length} wards; name one with --ward-name`);
    const ward = wards[0]!;
    await client.query("BEGIN");
    await client.query("SELECT set_config('seats.tenant_id', $1, true)", [ward.tenant_id]);
    await client.query(
      `INSERT INTO ward_boundary (tenant_id, outline, source_note, imported_at) VALUES ($1::uuid, $2::jsonb, $3, clock_timestamp())
       ON CONFLICT (tenant_id) DO UPDATE SET outline = EXCLUDED.outline, source_note = EXCLUDED.source_note, imported_at = EXCLUDED.imported_at`,
      [ward.tenant_id, JSON.stringify(outline), sourceNote],
    );
    await client.query("COMMIT");
    return { wardId: ward.tenant_id, wardName: ward.name };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  try {
    const args = parseImportArgs(process.argv.slice(2));
    const boundary = readBoundaryFile(args.file);
    const ward = await importBoundary(stackTarget(args.stack).ownerUrl, boundary.outline, args.wardName, args.sourceNote);
    process.stdout.write(`${JSON.stringify({ imported: true, ...ward, type: boundary.outline.type, polygons: boundary.polygons, vertices: boundary.vertices })}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
