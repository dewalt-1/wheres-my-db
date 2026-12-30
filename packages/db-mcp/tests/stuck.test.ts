import { describe, expect, it } from "vitest";
import { describeStuck, EstimateMemory, stuckSigns } from "../src/stuck.js";
import type { Stopover, TrainStatus } from "../src/types.js";

const day = (hhmm: string) => `2026-11-23T${hhmm}:00+01:00`;
const at = (hhmm: string) => Date.parse(day(hhmm));
const minutes = (a: string, b: string) => (at(b) - at(a)) / 60_000;

/** due/expected arrival, then due/expected departure. */
function stop(name: string, arr?: [string, string], dep?: [string, string], over: Partial<Stopover> = {}): Stopover {
  return {
    stationName: name, stationId: name, lat: 0, lon: 0, cancelled: false, alerts: [],
    ...(arr && { scheduledArrival: day(arr[0]), predictedArrival: day(arr[1]), arrivalDelayMinutes: minutes(arr[0], arr[1]) }),
    ...(dep && { scheduledDeparture: day(dep[0]), predictedDeparture: day(dep[1]), departureDelayMinutes: minutes(dep[0], dep[1]) }),
    ...over,
  };
}

/** ICE 124: left Duisburg at 15:52, due in Arnhem 44 minutes later. */
function ice124(arnhem: string, over: Partial<TrainStatus> = {}): TrainStatus {
  return {
    tripId: "t", name: "ICE 124", headsign: "Amsterdam Centraal", mode: "HIGHSPEED_RAIL", realTime: true, cancelled: false, alerts: [],
    stopovers: [
      stop("Köln Hbf", undefined, ["14:46", "14:50"]),
      stop("Duisburg Hbf", ["15:40", "15:50"], ["15:42", "15:52"]),
      stop("Arnhem Centraal", ["16:26", arnhem], ["16:28", "18:30"]),
      stop("Amsterdam Centraal", ["17:29", "19:00"]),
    ],
    ...over,
  };
}
const fresh = () => new EstimateMemory();

describe("stuckSigns: one look", () => {
  it("sees no sign on a train that keeps its time", () => {
    expect(stuckSigns(ice124("16:37"), at("16:10"), fresh())).toEqual({ status: "no-sign" });
  });

  it("says an overdue train is losing time, not that it stands still", () => {
    expect(stuckSigns(ice124("16:59"), at("16:56"), fresh())).toEqual({
      status: "losing-time", where: "between Duisburg Hbf and Arnhem Centraal", lastStop: "Duisburg Hbf", nextStop: "Arnhem Centraal", standing: false,
      minutesOnStretch: 64, plannedMinutes: 44, losingMinutes: 23,
    });
  });

  it("does the same when the operator expects it to lose 10+ minutes on this stretch", () => {
    const signs = stuckSigns(ice124("16:50"), at("16:05"), fresh());
    expect(signs).toMatchObject({ status: "losing-time", losingMinutes: 14 });
    expect(signs.minutesOnStretch).toBeUndefined();
  });

  it("notices a train standing at a stop well after it should have left", () => {
    const held = ice124("16:36"); // in at 16:36, planned to wait 2 minutes, now expected to leave 18:30
    expect(stuckSigns(held, at("16:50"), fresh())).toMatchObject({
      status: "losing-time", where: "at Arnhem Centraal", standing: true, minutesOnStretch: 14, plannedMinutes: 2,
    });
  });

  it("does not mind an early train waiting for its departure time", () => {
    const early = ice124("16:10");
    early.stopovers[2] = stop("Arnhem Centraal", ["16:26", "16:10"], ["16:28", "16:28"]);
    expect(stuckSigns(early, at("16:27"), fresh())).toEqual({ status: "no-sign" });
  });

  it("does not take a detour past cancelled stops for lost time", () => {
    const detour = ice124("16:59");
    detour.stopovers.splice(2, 0, stop("Oberhausen Hbf", ["15:50", "15:58"], ["15:51", "15:59"], { cancelled: true }));
    expect(stuckSigns(detour, at("16:56"), fresh())).toEqual({ status: "no-sign" });
  });

  it("is not checked without live data, before departure or after the last stop", () => {
    expect(stuckSigns(ice124("16:59", { realTime: false }), at("16:56"), fresh())).toEqual({ status: "not-checked", reason: "No live data for this train" });
    expect(stuckSigns(ice124("16:59"), at("14:00"), fresh())).toEqual({ status: "not-checked", reason: "The train is not under way" });
    expect(stuckSigns(ice124("16:59"), at("20:00"), fresh())).toEqual({ status: "not-checked", reason: "The train is not under way" });
  });
});

describe("stuckSigns: several looks", () => {
  it("says a train looks stuck when its arrival keeps slipping", () => {
    const memory = fresh();
    expect(stuckSigns(ice124("16:37"), at("16:20"), memory).status).toBe("no-sign");
    expect(stuckSigns(ice124("16:39"), at("16:25"), memory).status).toBe("no-sign");
    expect(stuckSigns(ice124("16:44"), at("16:30"), memory)).toMatchObject({
      status: "looks-stuck", slipped: { from: day("16:37"), to: day("16:44"), minutes: 7, inMinutes: 10 },
    });
  });

  it("sees it even when the source keeps moving the train along the route", () => {
    // Like S-Bahn trains near Köln and Hannover: every stop whose time has
    // come counts as passed, and the delay turns up at the stops after it.
    const s3 = (delay: number, passed: number): TrainStatus => ({
      ...ice124("16:37"),
      stopovers: ["A", "B", "C", "D", "E"].map((name, i) => {
        const due = `17:${String(10 + i * 4).padStart(2, "0")}`;
        const late = i < passed ? due : `17:${String(10 + i * 4 + delay).padStart(2, "0")}`;
        return stop(name, [due, late], [due, late]);
      }),
    });
    const memory = fresh();
    stuckSigns(s3(0, 2), at("17:15"), memory);
    expect(stuckSigns(s3(8, 3), at("17:24"), memory)).toMatchObject({ status: "looks-stuck", nextStop: "D", slipped: { minutes: 8 } });
  });

  it("drops the warning once the arrival holds still again", () => {
    const memory = fresh();
    stuckSigns(ice124("16:30"), at("16:00"), memory);
    expect(stuckSigns(ice124("16:39"), at("16:10"), memory).status).toBe("looks-stuck");
    expect(stuckSigns(ice124("16:39"), at("16:20"), memory).status).toBe("no-sign");
  });

  it("does not mind a slow drift", () => {
    const memory = fresh();
    stuckSigns(ice124("16:32"), at("15:55"), memory);
    expect(stuckSigns(ice124("16:38"), at("16:20"), memory)).toEqual({ status: "no-sign" });
  });
});

describe("describeStuck", () => {
  it("says where a stuck train is, how its arrival slipped, and what that means", () => {
    const memory = fresh();
    stuckSigns(ice124("16:59"), at("16:45"), memory);
    expect(describeStuck(stuckSigns(ice124("17:13"), at("17:00"), memory))).toEqual([
      "⚠ Looks stuck or crawling between Duisburg Hbf and Arnhem Centraal:",
      " • Its arrival at Arnhem Centraal slipped from 16:59 to 17:13 in the last 15 min",
      " • Left Duisburg Hbf 68 min ago; the timetable gives 44 min to Arnhem Centraal",
      " • Don't rely on the official times until they stop moving",
    ]);
  });

  it("says that one look cannot tell whether a train that lost time stands still", () => {
    expect(describeStuck(stuckSigns(ice124("16:59"), at("16:56"), fresh()))).toEqual([
      "⚠ Losing time between Duisburg Hbf and Arnhem Centraal:",
      " • Left Duisburg Hbf 64 min ago; the timetable gives 44 min to Arnhem Centraal",
      " • One look can't tell if it's standing still: ask again in 5 minutes",
    ]);
  });

  it("says nothing without a sign", () => {
    expect(describeStuck({ status: "no-sign" })).toEqual([]);
  });
});
