import { describe, expect, it } from "vitest";
import { compareSources, describeSources } from "../src/second-source.js";
import type { Stopover, TrainStatus } from "../src/types.js";

// ICE 124 on 23 November 2026, 17:13: held before Arnhem. The German record
// had it 40 minutes late into Amsterdam, the Dutch one 63.
const stop = (name: string, lat: number, lon: number, due: string, expected: string, over: Partial<Stopover> = {}): Stopover => ({
  stationName: name, stationId: name, lat, lon, cancelled: false, alerts: [],
  scheduledArrival: `2026-11-23T${due}:00+01:00`, predictedArrival: `2026-11-23T${expected}:00+01:00`,
  arrivalDelayMinutes: (Date.parse(`2026-11-23T${expected}:00Z`) - Date.parse(`2026-11-23T${due}:00Z`)) / 60_000,
  ...over,
});
const record = (tripId: string, stopovers: Stopover[], over: Partial<TrainStatus> = {}): TrainStatus => ({
  tripId, name: "ICE 124", headsign: "Amsterdam Centraal", mode: "HIGHSPEED_RAIL", realTime: true, cancelled: false, alerts: [], stopovers, ...over,
});
const german = record("20261123_13:34_de-DELFI_1", [
  stop("Duisburg Hbf", 51.4298, 6.7758, "15:40", "15:50"),
  stop("Arnhem Centraal", 51.985, 5.8987, "16:26", "17:11"),
  stop("Amsterdam Centraal", 52.3789, 4.9005, "17:29", "18:09"),
]);
const dutch = record("20261123_13:34_nl-OpenOV_2", [
  stop("Arnhem Centraal", 51.9851, 5.899, "16:26", "17:35"),
  stop("Amsterdam Centraal", 52.379, 4.9, "17:29", "18:32"),
]);

describe("compareSources", () => {
  it("gives a range when two sources differ by 10 minutes or more at the stop", () => {
    expect(compareSources(german, dutch, 2)).toEqual({
      atStation: "Amsterdam Centraal",
      delayMinutes: { low: 40, high: 65 },
      records: [{ source: "German", delayMinutes: 40 }, { source: "Dutch", delayMinutes: 63 }],
    });
  });

  it("measures both from the same timetable time, as feeds' timetables can differ", () => {
    const shifted = record(dutch.tripId, [stop("Amsterdam Centraal", 52.379, 4.9, "17:32", "18:32")]);
    expect(compareSources(german, shifted, 2)?.records[1]).toEqual({ source: "Dutch", delayMinutes: 63 });
  });

  it("says nothing when they roughly agree", () => {
    const close = record(dutch.tripId, [stop("Amsterdam Centraal", 52.379, 4.9, "17:29", "18:18")]);
    expect(compareSources(german, close, 2)).toBeUndefined();
  });

  it("says nothing when the other record has no live data, or not that stop, or cancels it", () => {
    expect(compareSources(german, { ...dutch, realTime: false }, 2)).toBeUndefined();
    expect(compareSources(german, dutch, 0)).toBeUndefined();
    const gone = record(dutch.tripId, [stop("Amsterdam Centraal", 52.379, 4.9, "17:29", "18:32", { cancelled: true })]);
    expect(compareSources(german, gone, 2)).toBeUndefined();
  });
});

describe("describeSources", () => {
  it("names both figures and the range", () => {
    expect(describeSources(compareSources(german, dutch, 2)!)).toBe(
      "Sources disagree at Amsterdam Centraal: German +40 min, Dutch +63 min. Expect about 40–65 min late.",
    );
  });
});
