// A driven leg as ordered stops. Each stretch between consecutive stops is a segment whose actual
// occupants are evaluated; every segment must pass. A plan that carries everyone eventually is not
// enough: a lone stretch anywhere denies the route (BL-028 A1, G2).
import { combine, evaluateSegment } from "./segment.ts";
import type { Decision, Occupant, SegmentContext, SegmentDecision } from "./types.ts";

export interface RouteStop {
  stopId: string;
  board: readonly string[];
  alight: readonly string[];
}

export interface RouteInput {
  // Occupants already aboard at the driver's origin (named ride-alongs from home).
  initialAboard: readonly string[];
  stops: readonly RouteStop[];
  occupants: Readonly<Record<string, Occupant>>;
}

export interface RouteSegment {
  index: number;
  from: string;
  to: string;
  aboard: string[];
  decision: SegmentDecision;
}

export interface RouteDecision {
  overall: Decision;
  segments: RouteSegment[];
  firstNonAllowing: number | null;
}

export function routeSegments(route: RouteInput): { from: string; to: string; aboard: string[] }[] {
  const aboard = [...route.initialAboard];
  const segments: { from: string; to: string; aboard: string[] }[] = [];
  let from = "origin";
  for (const stop of route.stops) {
    segments.push({ from, to: stop.stopId, aboard: [...aboard] });
    for (const id of stop.alight) {
      const at = aboard.indexOf(id);
      if (at < 0) throw new Error(`${id} alights at ${stop.stopId} without being aboard`);
      aboard.splice(at, 1);
    }
    for (const id of stop.board) {
      if (aboard.includes(id)) throw new Error(`${id} boards twice`);
      aboard.push(id);
    }
    from = stop.stopId;
  }
  if (aboard.length > 0) {
    throw new Error(`route ends with ${aboard.join(", ")} still aboard`);
  }
  return segments;
}

export function evaluateRoute(route: RouteInput, context: SegmentContext): RouteDecision {
  const segments = routeSegments(route).map((segment, index) => {
    const aboard = segment.aboard.map((id) => {
      const occupant = route.occupants[id];
      if (!occupant) throw new Error(`no facts for occupant ${id}`);
      return occupant;
    });
    return { index, ...segment, decision: evaluateSegment(aboard, context) };
  });
  const overall = combine(segments.map((segment) => segment.decision.overall));
  const first = segments.find((segment) => segment.decision.overall !== "allow");
  return { overall, segments, firstNonAllowing: first ? first.index : null };
}

// The route as actually driven when someone does not board or leaves (no-show, withdrawal, early
// drop-off): every later segment is re-checked without them (BL-028.G2).
export function withoutPerson(route: RouteInput, personId: string): RouteInput {
  return {
    initialAboard: route.initialAboard.filter((id) => id !== personId),
    stops: route.stops
      .map((stop) => ({
        stopId: stop.stopId,
        board: stop.board.filter((id) => id !== personId),
        alight: stop.alight.filter((id) => id !== personId),
      })),
    occupants: route.occupants,
  };
}

// Move a person's alighting to an earlier stop (dropped first), keeping everything else.
export function alightEarlier(route: RouteInput, personId: string, stopId: string): RouteInput {
  return {
    ...route,
    stops: route.stops.map((stop) => ({
      stopId: stop.stopId,
      board: stop.board,
      alight:
        stop.stopId === stopId
          ? [...stop.alight.filter((id) => id !== personId), personId]
          : stop.alight.filter((id) => id !== personId),
    })),
  };
}
