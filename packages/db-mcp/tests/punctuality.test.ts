import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { delayNow, lineNow, onTimeOdds, percent } from "../src/odds.js";
import { kindOf, lineKey, loadPunctuality, stationKey } from "../src/punctuality.js";
import { renderTrainStrip } from "../src/render.js";
import type { Stopover, TrainInArea, TrainStatus } from "../src/types.js";

// The table that ships with the server. Expected values were read from the raw
// archive (Sep-Nov 2026) with a separate query, not from this code.
const store = loadPunctuality()!;
const ice124 = (stationName: string, time: string) => store.usual({ name: "ICE 124", number: "124", mode: "HIGHSPEED_RAIL", stationName, scheduled: `2026-12-30T${time}:00+01:00` });

describe("names", () => {
  it("brings both sources' station names to one form", () => {
    for (const n of ["Köln Hbf", "Köln Hauptbahnhof", "Köln, Hbf"]) expect(stationKey(n)).toBe("kölnhbf");
    expect(stationKey("S+U Berlin Hauptbahnhof")).toBe(stationKey("Berlin Hbf (tief)"));
    expect(stationKey("Emmerich Bahnhof")).toBe(stationKey("Emmerich"));
  });
  it("uses the line for regional trains and the kind for long-distance ones", () => {
    expect(lineKey("RE5 (28526)", "R")).toBe("RE5");
    expect(lineKey("ICE 124", "L")).toBe("ICE");
    expect(kindOf("TRAM")).toBeUndefined();
  });
});

describe("the punctuality table", () => {
  it("is present, recent and complete", () => {
    expect(store.period).toBe("Sep–Nov 2026");
    expect(store.usual({ name: "RB1", mode: "REGIONAL_RAIL", stationName: "Nowhere", scheduled: "2026-12-30T12:00:00Z" })).toMatchObject({ basis: "kind" });
  });
  it("agrees with the raw archive for a known train", () => {
    // Raw: 83 runs, 1 cancelled, 71% within 5 min, 89% within 15 min, median 2, 1 in 10 at 14.9.
    const koeln = ice124("Köln Hbf", "14:49")!;
    expect(koeln).toMatchObject({ basis: "train", runs: 83, cancelledRuns: 1, typicalDelay: 2, badDelay: 15 });
    expect(koeln.onTime).toBeCloseTo(0.71, 1);
    expect(koeln.within15).toBeCloseTo(0.89, 1);
    // Raw at Düsseldorf: 49% within 5 min. It gets worse along the line.
    expect(ice124("Düsseldorf Hbf", "15:11")!.onTime).toBeCloseTo(0.49, 1);
  });
  it("finds the right station when the timetable has moved the train", () => {
    // ICE 713 left Köln at 17:31 in autumn; raw there: 61 runs, 7 cancelled.
    const moved = store.usual({ name: "ICE 713", number: "713", mode: "HIGHSPEED_RAIL", stationName: "Köln Hbf", scheduled: "2026-12-30T17:54:00+01:00" });
    expect(moved).toMatchObject({ basis: "train", runs: 61, cancelledRuns: 7 });
  });
  it("does not use another line's train that has the same number", () => {
    expect(store.usual({ name: "RE99", number: "20028", mode: "REGIONAL_RAIL", stationName: "Emmerich", scheduled: "2026-12-30T17:49:00+01:00" })?.basis).not.toBe("train");
    expect(store.usual({ name: "RE19", number: "20028", mode: "REGIONAL_RAIL", stationName: "Emmerich", scheduled: "2026-12-30T17:49:00+01:00" })).toMatchObject({ basis: "train", runs: 82 });
  });
  it("falls back to the line at that station for a train it has never seen", () => {
    expect(store.usual({ name: "ICE 9999", number: "9999", mode: "HIGHSPEED_RAIL", stationName: "Köln Hbf", scheduled: "2026-12-30T12:00:00Z" })).toMatchObject({ basis: "line" });
  });
  it("refuses a table of another format instead of reading nonsense from it", () => {
    const file = join(mkdtempSync(join(tmpdir(), "wmdb-")), "t.gz");
    writeFileSync(file, gzipSync(JSON.stringify({ meta: { format: 1, from: "2026-09", to: "2026-11" }, trains: {}, lines: {}, kinds: {}, later: {} })));
    expect(loadPunctuality(file)).toBeUndefined();
    writeFileSync(file, "not a table");
    expect(loadPunctuality(file)).toBeUndefined();
    expect(loadPunctuality("/nowhere")).toBeUndefined();
  });
});

describe("once a train is late", () => {
  it("is less likely on time the later it is, and more likely the longer it has to recover", () => {
    const p = (late: number, ahead: number) => store.later("HIGHSPEED_RAIL", late, ahead)!.onTime;
    expect(p(1, 60)).toBeGreaterThan(p(8, 60));
    expect(p(8, 60)).toBeGreaterThan(p(15, 60));
    expect(p(15, 60)).toBeLessThan(0.1);
    expect(p(15, 240)).toBeGreaterThan(p(15, 30));
  });
  it("takes the train's own record into account", () => {
    const usual = (onTime: number) => ({ basis: "train" as const, runs: 80, onTime, within15: 0.8 });
    const p = (u?: ReturnType<typeof usual>) => store.later("REGIONAL_RAIL", 1, 60, u)!.onTime;
    expect(p(usual(0.4))).toBeLessThan(p());
    expect(p(usual(0.97))).toBeGreaterThan(p());
  });
});

const T0 = Date.parse("2026-11-23T15:52:00Z");
const stop = (stationName: string, sched: string, late: number, over: Partial<Stopover> = {}): Stopover => {
  const at = `2026-11-23T${sched}:00Z`;
  const then = new Date(Date.parse(at) + late * 60_000).toISOString();
  return { stationName, stationId: stationName, lat: 0, lon: 0, cancelled: false, alerts: [], scheduledArrival: at, scheduledDeparture: at, predictedArrival: then, predictedDeparture: then, arrivalDelayMinutes: late, departureDelayMinutes: late, ...over };
};
const run = (stopovers: Stopover[], over: Partial<TrainStatus> = {}): TrainStatus =>
  ({ tripId: "t", name: "ICE 124", trainNumber: "124", headsign: "Amsterdam", mode: "HIGHSPEED_RAIL", realTime: true, cancelled: false, alerts: [], stopovers, ...over });

describe("delayNow", () => {
  it("knows a train standing between stops is later than at its last stop", () => {
    // ICE 124 at 16:52: 21 late at Oberhausen, due at Arnhem 16:28, not there yet.
    const stuck = run([stop("Oberhausen", "14:33", 21), stop("Arnhem", "15:28", 0, { predictedArrival: "2026-11-23T15:57:00Z", predictedDeparture: "2026-11-23T15:57:00Z", arrivalDelayMinutes: 5 }), stop("Utrecht", "16:02", 0, { predictedDeparture: "2026-11-23T16:30:00Z" })]);
    expect(delayNow(stuck, T0)).toMatchObject({ minutes: 24, underWay: true });
  });
  it("gives nothing without live data", () => expect(delayNow(run([stop("A", "14:00", 0)], { realTime: false }), T0)).toBeUndefined());
});

describe("onTimeOdds", () => {
  const ahead = [stop("Köln Hbf", "16:49", 0), stop("Düsseldorf Hbf", "17:11", 0)];
  it("uses the train's record before it starts, and the situation once it is late", () => {
    expect(onTimeOdds(run(ahead, { realTime: false }), 0, store, T0).status).toBe("usual");
    expect(onTimeOdds(run(ahead), 0, store, T0).status).toBe("usual");
    const late = onTimeOdds(run([stop("Bonn", "15:30", 18), ...ahead]), 1, store, T0);
    expect(late).toMatchObject({ status: "running", atStation: "Köln Hbf", running: { delayNowMinutes: 18, minutesAhead: 79 } });
    expect(late.running!.onTimePercent).toBeLessThanOrEqual(20);
    expect(late.running!.likelyDelayMinutes.low).toBeLessThan(late.running!.likelyDelayMinutes.high);
  });
  it("gives no odds for a cancelled or passed stop", () => {
    expect(onTimeOdds(run([stop("A", "16:30", 0, { cancelled: true })]), 0, store, T0).status).toBe("unknown");
    expect(onTimeOdds(run([stop("A", "14:30", 0), stop("B", "16:30", 0)]), 0, store, T0).status).toBe("unknown");
  });
  it("shows chances in steps of 5, and the basis, in the diagram", () => {
    const status = run(ahead, { realTime: false });
    const text = renderTrainStrip(status, T0, 0, undefined, undefined, undefined, undefined, onTimeOdds(status, 0, store, T0));
    expect(text).toMatch(/How likely on time at Köln Hbf:\n • Usually: about \d*[05]% within 5 min, about \d*[05]% within 15 min \(.*Sep–Nov 2026\)/);
    expect([percent(0.02), percent(0.33), percent(0.99)]).toEqual([0, 35, 100]);
  });
});

describe("lineNow", () => {
  const tram = (trainName: string, delayMinutes: number, realTime = true) => ({ trainName, mode: "TRAM", delayMinutes, realTime }) as TrainInArea;
  const status = run([], { name: "16", mode: "TRAM" });
  it("counts the line's vehicles on the road and calls it that, not a probability", () => {
    const odds = lineNow(status, "Neumarkt", [tram("16", 0), tram("16", 3), tram("16", 12), tram("18", 40), tram("16", 0, false)]);
    expect(odds).toEqual({ status: "line-now", atStation: "Neumarkt", lineNow: { running: 3, onTime: 2, worstDelayMinutes: 12 } });
    expect(renderTrainStrip(status, T0, undefined, undefined, undefined, undefined, undefined, odds)).toContain("Right now 2 of 3 on this line are within 5 min, the worst +12 min (no past data");
  });
  it("says nothing with too few vehicles", () => expect(lineNow(status, "N", [tram("16", 0)]).status).toBe("unknown"));
});
