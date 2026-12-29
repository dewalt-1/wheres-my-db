import { describe, expect, it } from "vitest";
import { routeChanges } from "../src/route-changes.js";
import { renderTrainStrip } from "../src/render.js";
import type { Stopover, TrainStatus } from "../src/types.js";

// ICE 108 on 29 Dec 2026: skipped Köln, ended at Dortmund instead of Hamburg-Altona.
const T0 = Date.parse("2026-12-29T16:00:00Z");
const stop = (stationName: string, min: number, cancelled = false): Stopover =>
  ({ stationName, stationId: stationName, lat: 0, lon: 0, cancelled, alerts: [], track: "5",
    scheduledDeparture: new Date(T0 + min * 60_000).toISOString(), predictedDeparture: new Date(T0 + min * 60_000).toISOString() }) as Stopover;
const status = (stopovers: Stopover[]): TrainStatus =>
  ({ tripId: "t", name: "ICE 108", headsign: "Hamburg-Altona", mode: "HIGHSPEED_RAIL", realTime: true, cancelled: false, alerts: [], stopovers });
const ice108 = status([
  stop("Frankfurt", -60), stop("Köln Hbf", 20, true), stop("Düsseldorf Hbf", 40), stop("Dortmund Hbf", 90),
  stop("Münster", 120, true), stop("Hamburg-Altona", 240, true),
]);

describe("routeChanges", () => {
  it("reports the user's cancelled stop, where the run now ends, and skipped stops", () => {
    expect(routeChanges(ice108, 1)).toEqual({
      changed: true, boardingStopCancelled: true, endsEarlyAt: "Dortmund Hbf", plannedEnd: "Hamburg-Altona", skippedStops: ["Köln Hbf"],
    });
  });
  it("reports a run that starts later than planned", () => {
    expect(routeChanges(status([stop("A", 0, true), stop("B", 10), stop("C", 20)]))).toMatchObject({ changed: true, startsAt: "B", skippedStops: [] });
  });
  it("is quiet when nothing is cancelled, and leaves a fully cancelled run to its own message", () => {
    expect(routeChanges(status([stop("A", 0), stop("B", 10)]), 0)).toEqual({ changed: false, skippedStops: [] });
    expect(routeChanges({ ...ice108, cancelled: true }, 1)).toEqual({ changed: false, skippedStops: [] });
    expect(routeChanges(status([stop("A", 0, true), stop("B", 10, true)]), 0).changed).toBe(false);
  });
});

describe("renderTrainStrip with cancelled stops", () => {
  it("opens with the cancellation and does not tell the user to board there", () => {
    const lines = renderTrainStrip(ice108, T0, 1).split("\n");
    expect(lines.slice(0, 3)).toEqual([
      "ICE 108 → Hamburg-Altona  (live)",
      "✕ Your stop is cancelled: this train does not stop at Köln Hbf",
      "✕ Ends early at Dortmund Hbf, not at Hamburg-Altona",
    ]);
    const koeln = lines.find((l) => l.includes(" ✕  Köln Hbf"));
    expect(koeln).toContain("stop cancelled, ← your stop");
    expect(koeln).not.toMatch(/platform|you board here/);
  });
  it("does not repeat the user's stop among the skipped ones, but names others", () => {
    expect(renderTrainStrip(ice108, T0, 2)).toContain("✕ Skips Köln Hbf");
    expect(renderTrainStrip(ice108, T0, 1)).not.toContain("Skips");
  });
});
