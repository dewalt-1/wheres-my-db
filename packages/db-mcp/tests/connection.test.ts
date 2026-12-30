import { describe, expect, it } from "vitest";
import { chanceOfChange, delayCurve, oddsOfChange, type ChangeTrain } from "../src/connection.js";
import { loadPunctuality } from "../src/punctuality.js";

// A train on time (5 min) in 60% of runs, within 15 min in 80%, half of them
// at most 3 min late, one in ten 30+ min late, never cancelled.
const typical = delayCurve({ onTime: 0.6, within15: 0.8, typical: 3, bad: 30, cancelled: 0 });
const punctual = delayCurve({ onTime: 0.98, within15: 0.99, typical: 0, bad: 2, cancelled: 0 });

describe("delayCurve", () => {
  it("passes through the figures it was given", () => {
    expect(typical(5)).toBeCloseTo(0.6);
    expect(typical(15)).toBeCloseTo(0.8);
    expect(typical(3)).toBeCloseTo(0.5);
    expect(typical(30)).toBeCloseTo(0.9);
  });

  it("only ever rises, from nothing to every run that is not cancelled", () => {
    const some = delayCurve({ onTime: 0.45, within15: 0.6, typical: 8, bad: 48, cancelled: 0.08 });
    let before = 0;
    for (let d = -10; d <= 400; d++) {
      expect(some(d)).toBeGreaterThanOrEqual(before);
      before = some(d);
    }
    expect(some(-10)).toBe(0);
    expect(some(400)).toBeGreaterThan(0.9);
    expect(some(400)).toBeLessThanOrEqual(0.92);
  });

  it("copes with figures that contradict each other a little, as smoothed ones can", () => {
    // Median 4 would put half the runs under 5 min; the smoothed share says 45%.
    const odd = delayCurve({ onTime: 0.45, within15: 0.8, typical: 4, bad: 12, cancelled: 0 });
    expect(odd(5)).toBeCloseTo(0.45);
    expect(odd(4)).toBeLessThanOrEqual(0.45);
    expect(odd(12)).toBeLessThanOrEqual(0.8);
  });
});

describe("chanceOfChange", () => {
  it("is the chance to arrive in time when the next train is punctual", () => {
    expect(chanceOfChange(typical, punctual, 5)).toBeCloseTo(0.6, 1);
    expect(chanceOfChange(typical, punctual, 15)).toBeCloseTo(0.8, 1);
  });

  it("rises with the time to spare, and when the next train is often late too", () => {
    expect(chanceOfChange(typical, punctual, 10)).toBeGreaterThan(chanceOfChange(typical, punctual, 2));
    expect(chanceOfChange(typical, typical, 5)).toBeGreaterThan(chanceOfChange(typical, punctual, 5) + 0.05);
  });

  it("counts a cancelled train as a missed change, whichever of the two it is", () => {
    const cancelledOften = delayCurve({ onTime: 0.78, within15: 0.79, typical: 0, bad: 2, cancelled: 0.2 });
    expect(chanceOfChange(cancelledOften, punctual, 30)).toBeLessThan(0.81);
    expect(chanceOfChange(punctual, cancelledOften, 30)).toBeLessThan(0.81);
  });

  it("does not let the next train leave early", () => {
    const early = delayCurve({ onTime: 1, within15: 1, typical: -2, bad: 0, cancelled: 0 });
    expect(chanceOfChange(punctual, early, 3)).toBeGreaterThan(0.9);
  });
});

describe("oddsOfChange: real trains, the table that ships with the server", () => {
  const store = loadPunctuality()!;
  // ICE 103 is typically 16 min late at Mannheim; ICE 593 leaves 7 min after it is due.
  const ice103: ChangeTrain = { name: "ICE 103", number: "103", mode: "HIGHSPEED_RAIL", stationName: "Mannheim, Hauptbahnhof", scheduled: "2026-12-30T10:26:00+01:00" };
  const ice593: ChangeTrain = { name: "ICE 593", number: "593", mode: "HIGHSPEED_RAIL", stationName: "Mannheim, Hauptbahnhof", scheduled: "2026-12-30T10:33:00+01:00" };
  const now = (delayMinutes: number, minutesAhead: number) => ({ delayMinutes, minutesAhead });

  it("warns about a change that looks fine in the timetable", () => {
    const chance = oddsOfChange(store, ice103, ice593, 2)!;
    expect(chance).toBeGreaterThan(0.3);
    expect(chance).toBeLessThan(0.6);
  });

  it("follows what the trains are doing once they run", () => {
    const usual = oddsOfChange(store, ice103, ice593, 2)!;
    const onTimeNow = oddsOfChange(store, { ...ice103, now: now(0, 20) }, ice593, 2)!;
    const lateNow = oddsOfChange(store, { ...ice103, now: now(25, 20) }, ice593, 2)!;
    expect(onTimeNow).toBeGreaterThan(usual + 0.2);
    expect(lateNow).toBeLessThan(0.25);
    // The next train is late as well: the change is on again.
    expect(oddsOfChange(store, { ...ice103, now: now(25, 20) }, { ...ice593, now: now(40, 30) }, 2)!).toBeGreaterThan(0.75);
  });

  it("does not guess for trams and buses, which have no past data", () => {
    expect(oddsOfChange(store, { ...ice103, mode: "TRAM" }, ice593, 2)).toBeUndefined();
    expect(oddsOfChange(store, ice103, { ...ice593, mode: "BUS" }, 2)).toBeUndefined();
  });
});
