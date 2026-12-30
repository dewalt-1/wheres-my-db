// Some trains are reported by two sources, mostly those that cross a border:
// once by the German one and once by the other country's. When the two differ
// clearly at a stop, neither is a fact, so the answer is the range between
// them.

import { sameStop } from "./line-ahead.js";
import type { SourcesDisagree, Stopover, TrainInArea, TrainStatus } from "./types.js";

/** Smaller differences are ordinary: sources update at different moments. */
const MIN_DIFFERENCE_MINUTES = 10;

const SOURCE_NAMES: Readonly<Record<string, string>> = {
  at: "Austrian", be: "Belgian", ch: "Swiss", cz: "Czech", de: "German", dk: "Danish",
  fr: "French", it: "Italian", lu: "Luxembourg", nl: "Dutch", pl: "Polish",
};

/** "20261123_13:34_nl-OpenOV_2" comes from a Dutch source. */
function sourceName(tripId: string): string {
  const country = /^\d{8}_\d{2}:\d{2}_([a-z]{2})-/.exec(tripId)?.[1] ?? "";
  return SOURCE_NAMES[country] ?? "Another source";
}

const scheduledAt = (s: Stopover) => s.scheduledArrival ?? s.scheduledDeparture;
const expectedAt = (s: Stopover) => s.predictedArrival ?? s.predictedDeparture;

/** The trip id of the same train's record from another source, if it has one. */
export function otherRecordOf(tripId: string, trains: TrainInArea[]): string | undefined {
  const own = trains.find((t) => t.tripId === tripId || t.otherTripId === tripId);
  return own?.tripId === tripId ? own.otherTripId : own?.tripId;
}

/** Both sources' delay at one stop, or undefined when they roughly agree. */
export function compareSources(mine: TrainStatus, other: TrainStatus, targetIndex: number): SourcesDisagree | undefined {
  const stop = mine.stopovers[targetIndex];
  const same = stop && other.stopovers.find((s) => sameStop(s, stop));
  if (!stop || !same || !mine.realTime || !other.realTime || stop.cancelled || same.cancelled) return undefined;
  // Both from one timetable time: sources' timetables can be minutes apart.
  const due = Date.parse(scheduledAt(stop) ?? "");
  const [a, b] = [stop, same].map((s) => Math.round((Date.parse(expectedAt(s) ?? "") - due) / 60_000));
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) < MIN_DIFFERENCE_MINUTES) return undefined;
  return {
    atStation: stop.stationName,
    delayMinutes: { low: Math.max(0, Math.floor(Math.min(a, b) / 5) * 5), high: Math.ceil(Math.max(a, b) / 5) * 5 },
    records: [
      { source: sourceName(mine.tripId), delayMinutes: a },
      { source: sourceName(other.tripId), delayMinutes: b },
    ],
  };
}

const signed = (minutes: number) => (minutes >= 1 ? `+${minutes} min` : "on time");

/** One line for the text diagram. */
export function describeSources(d: SourcesDisagree): string {
  const each = d.records.map((r) => `${r.source} ${signed(r.delayMinutes)}`).join(", ");
  return `Sources disagree at ${d.atStation}: ${each}. Expect about ${d.delayMinutes.low}–${d.delayMinutes.high} min late.`;
}
