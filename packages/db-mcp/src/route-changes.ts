// What a traveller must know before any delay: is my stop cancelled, does
// the train end early or start late, does it skip stops? Pure functions.

import type { RouteChanges, TrainStatus } from "./types.js";

export function routeChanges(status: TrainStatus, boardingStopIndex?: number): RouteChanges {
  const stops = status.stopovers;
  const served = stops.map((s, i) => (s.cancelled ? -1 : i)).filter((i) => i >= 0);
  // A fully cancelled run has its own message.
  if (status.cancelled || served.length === 0 || served.length === stops.length) return { changed: false, skippedStops: [] };
  const first = served[0];
  const last = served[served.length - 1];
  const out: RouteChanges = {
    changed: true,
    skippedStops: stops.slice(first, last).filter((s) => s.cancelled).map((s) => s.stationName),
  };
  if (boardingStopIndex !== undefined && stops[boardingStopIndex]?.cancelled) out.boardingStopCancelled = true;
  if (first > 0) out.startsAt = stops[first].stationName;
  if (last < stops.length - 1) {
    out.endsEarlyAt = stops[last].stationName;
    out.plannedEnd = stops[stops.length - 1].stationName;
  }
  return out;
}
