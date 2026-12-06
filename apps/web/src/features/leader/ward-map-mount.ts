/** Leader screen: the ward map (P6). Shows the meetinghouse pin and, when one was imported, the ward
 * outline, over OpenStreetMap raster tiles. DISPLAY ONLY: the outline never decides who belongs to
 * the ward or who gets a ride, and this screen shows no member, home or pickup location. The server
 * decides who is a leader on every request; a non-leader is told only that the map is not available.
 * The map library is loaded on demand so the other screens do not carry it. */
export interface WardMapOptions {
  wardId: string;
  /** Scoped same-origin fetch from the shell (abort, session generation, epoch). */
  fetcher: typeof fetch;
  signal: AbortSignal;
}
type Ring = [number, number][];
type Outline = { type: "Polygon"; coordinates: Ring[] } | { type: "MultiPolygon"; coordinates: Ring[][] };
interface WardMapFacts { meetinghouse: { lat: number; lon: number } | null; outline: Outline | null }

const OSM_TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const OSM_CREDIT = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

function readFacts(body: unknown): WardMapFacts | null {
  const value = body && typeof body === "object" ? (body as { value?: unknown }).value : null;
  if (!value || typeof value !== "object") return null;
  const { meetinghouse, outline } = value as { meetinghouse?: unknown; outline?: unknown };
  const point = meetinghouse as { lat?: unknown; lon?: unknown } | null | undefined;
  const shape = outline as { type?: unknown; coordinates?: unknown } | null | undefined;
  if (point != null && !(typeof point.lat === "number" && typeof point.lon === "number" && Math.abs(point.lat) <= 90 && Math.abs(point.lon) <= 180)) return null;
  if (shape != null && !((shape.type === "Polygon" || shape.type === "MultiPolygon") && Array.isArray(shape.coordinates))) return null;
  return { meetinghouse: point ? { lat: point.lat as number, lon: point.lon as number } : null, outline: (shape as Outline | null | undefined) ?? null };
}

export function mountWardMap(root: HTMLElement, options: WardMapOptions) {
  const doc = root.ownerDocument;
  let live = true, removeMap: (() => void) | null = null;
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
    const node = doc.createElement(tag); if (text !== undefined) node.textContent = text; return node;
  };
  const section = element("section"); section.setAttribute("aria-label", "Ward map");
  const status = element("p"); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  const host = element("div"); host.setAttribute("data-ward-map", ""); host.hidden = true;
  host.style.cssText = "width:100%;height:min(70vh,32rem);border:1px solid #cbd8cf;border-radius:.5rem;";
  const credit = element("p", "Map data © OpenStreetMap contributors."); credit.hidden = true;
  section.append(element("h2", "Ward map"), status,
    element("p", "The outline is for display only. It never decides who belongs to the ward or who gets a ride."), host, credit);
  root.append(section);
  const say = (message: string) => { if (live) status.textContent = message; };
  const current = () => live && !options.signal.aborted;

  async function load() {
    say("Loading the ward map…");
    let response: Response, body: unknown = null;
    try {
      response = await options.fetcher("/v1/ward/map", { method: "GET", headers: { accept: "application/json", "x-seats-ward": options.wardId } });
      try { body = await response.json(); } catch { body = null; }
    } catch { if (current()) say("The ward map could not be loaded. Try again."); return; }
    if (!current()) return;
    if (response.status === 403) { say("Only a community leader can see the ward map."); return; }
    const facts = response.status === 200 ? readFacts(body) : null;
    if (!facts) { say("The ward map could not be loaded. Try again."); return; }
    if (!facts.meetinghouse && !facts.outline) { say("No meetinghouse location or ward outline has been set up yet."); return; }
    try {
      const [maplibre, worker] = await Promise.all([
        import("maplibre-gl"), import("maplibre-gl/dist/maplibre-gl-worker.mjs?url"), import("maplibre-gl/dist/maplibre-gl.css"),
      ]);
      if (!current()) return;
      maplibre.setWorkerUrl(new URL(worker.default, doc.baseURI).href);
      host.hidden = false; credit.hidden = false;
      const points: [number, number][] = facts.meetinghouse ? [[facts.meetinghouse.lon, facts.meetinghouse.lat]] : [];
      if (facts.outline) {
        const polygons = facts.outline.type === "Polygon" ? [facts.outline.coordinates] : facts.outline.coordinates;
        for (const polygon of polygons) for (const ring of polygon) for (const point of ring) points.push([point[0], point[1]]);
      }
      const bounds = new maplibre.LngLatBounds(points[0]!, points[0]!);
      for (const point of points) bounds.extend(point);
      const map = new maplibre.Map({
        container: host,
        style: { version: 8, sources: { osm: { type: "raster", tiles: [OSM_TILES], tileSize: 256, maxzoom: 19, attribution: OSM_CREDIT } },
          layers: [{ id: "osm", type: "raster", source: "osm" }] },
        center: bounds.getCenter(), zoom: 13, attributionControl: { compact: false },
      });
      removeMap = () => map.remove();
      if (facts.meetinghouse) {
        const marker = new maplibre.Marker({ color: "#245d48" }).setLngLat([facts.meetinghouse.lon, facts.meetinghouse.lat]).addTo(map);
        marker.getElement().setAttribute("aria-label", "Meetinghouse"); marker.getElement().setAttribute("data-meetinghouse-pin", "");
      }
      map.on("load", () => {
        if (!current()) return;
        if (facts.outline) {
          map.addSource("ward-outline", { type: "geojson", data: { type: "Feature", properties: {}, geometry: facts.outline } });
          map.addLayer({ id: "ward-outline-fill", type: "fill", source: "ward-outline", paint: { "fill-color": "#b3261e", "fill-opacity": 0.08 } });
          map.addLayer({ id: "ward-outline-line", type: "line", source: "ward-outline", paint: { "line-color": "#b3261e", "line-width": 3 } });
        }
        if (points.length > 1) map.fitBounds(bounds, { padding: 40, duration: 0, maxZoom: 16 });
        host.setAttribute("data-ward-map", facts.outline ? "outline" : "pin");
        map.once("idle", () => { if (current()) host.setAttribute("data-ward-map-drawn", ""); });
        say(facts.meetinghouse && facts.outline ? "Showing the meetinghouse and the ward outline."
          : facts.outline ? "Showing the ward outline. No meetinghouse location has been set up yet."
          : "Showing the meetinghouse. No ward outline has been imported.");
      });
    } catch { if (current()) { host.hidden = true; credit.hidden = true; say("The map could not be drawn on this device."); } }
  }

  const end = () => { live = false; try { removeMap?.(); } catch { /* already gone */ } removeMap = null; root.replaceChildren(); };
  void load();
  return { hasUncertainIntent: () => false, clear: end, dispose: end };
}
