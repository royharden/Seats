/**
 * Ward outline import validation (P6). DISPLAY ONLY: the outline is drawn on the leader's ward map
 * and nothing else. It never decides membership, eligibility or placement (BL-030 G6; round-2
 * answers R2 row 28), so nothing here answers "is this point inside?" and nothing may be added that
 * does.
 *
 * Accepts GeoJSON in WGS84 (EPSG:4326, [longitude, latitude]): a bare Polygon or MultiPolygon, a
 * Feature holding one, or a FeatureCollection with exactly one such Feature. Returns the bare
 * geometry with positions cut to [lon, lat], which is what gets stored.
 */
export const BOUNDARY_MAX_BYTES = 1_048_576;
export const BOUNDARY_MAX_VERTICES = 10_000;

export type BoundaryRing = [number, number][];
export type WardOutline =
  | { type: "Polygon"; coordinates: BoundaryRing[] }
  | { type: "MultiPolygon"; coordinates: BoundaryRing[][] };

export type BoundaryParse =
  | { ok: true; outline: WardOutline; polygons: number; vertices: number }
  | { ok: false; message: string };

const fail = (message: string): BoundaryParse => ({ ok: false, message });
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Unwraps Feature / one-feature FeatureCollection down to the geometry object, or says why not. */
function geometryOf(value: unknown): Record<string, unknown> | string {
  if (!isObject(value)) return "The file must hold one GeoJSON object (a Polygon, a MultiPolygon, or a Feature containing one).";
  if (value.type === "FeatureCollection") {
    const features = value.features;
    if (!Array.isArray(features) || features.length !== 1) {
      return `A FeatureCollection must hold exactly one feature (the ward outline); this one holds ${Array.isArray(features) ? features.length : 0}.`;
    }
    return geometryOf(features[0]);
  }
  if (value.type === "Feature") {
    if (!isObject(value.geometry)) return "The feature has no geometry.";
    return value.geometry;
  }
  return value;
}

export function parseWardBoundary(text: string): BoundaryParse {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > BOUNDARY_MAX_BYTES) return fail(`The file is too large: ${bytes} bytes (the limit is ${BOUNDARY_MAX_BYTES} bytes, 1 MB). Simplify the outline and try again.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("The file is not valid JSON. Export the outline as GeoJSON (.geojson) and try again.");
  }
  return validateWardGeometry(parsed);
}

/** Validates an already-parsed GeoJSON value (also used for the geometry built from a KML file). */
function validateWardGeometry(parsed: unknown): BoundaryParse {
  const geometry = geometryOf(parsed);
  if (typeof geometry === "string") return fail(geometry);
  if (geometry.type !== "Polygon" && geometry.type !== "MultiPolygon") {
    return fail(`Unsupported geometry type "${String(geometry.type)}": the ward outline must be a Polygon or a MultiPolygon.`);
  }
  if (!Array.isArray(geometry.coordinates)) return fail("The geometry has no coordinates.");
  const polygons: unknown[] = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  if (polygons.length === 0) return fail("The outline has no polygons.");

  let vertices = 0;
  const out: BoundaryRing[][] = [];
  for (const [p, polygon] of polygons.entries()) {
    if (!Array.isArray(polygon) || polygon.length === 0) return fail(`Polygon ${p + 1} has no rings.`);
    const rings: BoundaryRing[] = [];
    for (const [r, ring] of polygon.entries()) {
      const where = `Polygon ${p + 1}, ring ${r + 1}`;
      if (!Array.isArray(ring) || (ring.length > 0 && !Array.isArray(ring[0]))) return fail(`${where} is not a list of [longitude, latitude] points. Check that the type (Polygon or MultiPolygon) matches how the coordinates are nested.`);
      if (ring.length < 4) return fail(`${where} has ${ring.length} points; a ring needs at least 4 (the first point repeated at the end).`);
      vertices += ring.length;
      if (vertices > BOUNDARY_MAX_VERTICES) return fail(`The outline has more than ${BOUNDARY_MAX_VERTICES} points. Simplify it and try again.`);
      const points: BoundaryRing = [];
      for (const [i, point] of ring.entries()) {
        if (!Array.isArray(point) || point.length < 2 || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
          return fail(`${where}, point ${i + 1} is not a [longitude, latitude] pair of numbers.`);
        }
        const [lon, lat] = point as [number, number];
        if (lon < -180 || lon > 180 || lat < -90 || lat > 90) {
          return fail(`${where}, point ${i + 1} is out of range: [${lon}, ${lat}]. Longitude must be -180 to 180 and latitude -90 to 90, in that order (WGS84 / EPSG:4326).`);
        }
        points.push([lon, lat]);
      }
      const first = points[0]!, last = points[points.length - 1]!;
      if (first[0] !== last[0] || first[1] !== last[1]) return fail(`${where} is not closed: its last point must equal its first point.`);
      rings.push(points);
    }
    out.push(rings);
  }
  const outline: WardOutline = geometry.type === "Polygon" ? { type: "Polygon", coordinates: out[0]! } : { type: "MultiPolygon", coordinates: out };
  return { ok: true, outline, polygons: out.length, vertices };
}

/**
 * KML import (P13): reads only the polygon subset of a KML file (Google My Maps, Google Earth,
 * county GIS exports). Every <Polygon> anywhere in the file is kept, including those inside
 * <MultiGeometry> and <Folder>; points, lines, placemark names, styles and everything else are
 * ignored. Each polygon's <outerBoundaryIs> and <innerBoundaryIs> LinearRing coordinates
 * ("lon,lat[,alt]" tuples separated by whitespace) become one GeoJSON polygon, and the result then
 * goes through exactly the same validation as a GeoJSON file. One polygon is stored as a Polygon,
 * several as a MultiPolygon. No dependency: a minimal reader for this subset, not a general KML parser.
 */
export function parseWardBoundaryKml(text: string): BoundaryParse {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > BOUNDARY_MAX_BYTES) return fail(`The file is too large: ${bytes} bytes (the limit is ${BOUNDARY_MAX_BYTES} bytes, 1 MB). Simplify the outline and try again.`);
  const body = text.replace(/<!--[\s\S]*?-->/g, "");
  if (!/<(?:[\w-]+:)?kml\b/i.test(body)) return fail("The file is not KML: it has no <kml> element. Export the outline as KML (.kml) or GeoJSON (.geojson) and try again.");
  const tag = (name: string) => `<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${name}>`;
  const polygons: unknown[] = [];
  for (const polygon of body.matchAll(new RegExp(tag("Polygon"), "gi"))) {
    // A tuple with an empty part (for example "-75.03, 39.98" with a space after the comma) becomes
    // NaN, so validation refuses it as "not a [longitude, latitude] pair" instead of reading 0.
    const ring = (coordinates: string) => coordinates.trim().split(/\s+/).filter(Boolean)
      .map((tuple) => tuple.split(",").slice(0, 2).map((part) => (part.trim() === "" ? NaN : Number(part))));
    const rings = (block: string) => [...block.matchAll(new RegExp(tag("coordinates"), "gi"))].map((match) => ring(match[1]!));
    const outer = new RegExp(tag("outerBoundaryIs"), "i").exec(polygon[1]!)?.[1];
    if (outer === undefined) return fail(`Polygon ${polygons.length + 1} in the KML file has no outer boundary.`);
    // Every LinearRing inside each innerBoundaryIs is a hole; some exporters put several in one.
    const inner = [...polygon[1]!.matchAll(new RegExp(tag("innerBoundaryIs"), "gi"))].flatMap((match) => rings(match[1]!));
    polygons.push([ring(new RegExp(tag("coordinates"), "i").exec(outer)?.[1] ?? ""), ...inner]);
  }
  if (polygons.length === 0) return fail("The KML file has no polygon. Draw the ward outline as a shape (polygon), not as pins or a line, and export it again.");
  return validateWardGeometry(polygons.length === 1 ? { type: "Polygon", coordinates: polygons[0] } : { type: "MultiPolygon", coordinates: polygons });
}

/** Chooses the reader by file name: .kml is read as KML, anything else as GeoJSON. */
export function parseWardBoundaryFile(fileName: string, text: string): BoundaryParse {
  return /\.kml$/i.test(fileName) ? parseWardBoundaryKml(text) : parseWardBoundary(text);
}
