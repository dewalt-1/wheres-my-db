// Will the traveller make the change? Both trains can be late, so this
// weighs every delay of the first train against every delay of the second.
// The delays come from past months (punctuality.ts), or, once a train is
// running, from what became of trains that were this late.

import { percent } from "./odds.js";
import type { LaterPunctuality, PunctualityStore, UsualPunctuality } from "./punctuality.js";
import type { NextTrainChange, Stopover, TrainStatus } from "./types.js";

/** Chance (0-1) that a train runs and is at most this many minutes late. */
export type DelayCurve = (minutes: number) => number;

/** What is known about a train's delays at one stop. */
export interface DelayFigures {
  /** Chance (0-1) to run and be at most 5 minutes late. */
  onTime: number;
  within15: number;
  /** Half of the runs that are not cancelled are at most this late. */
  typical?: number;
  /** One in ten is at least this late. */
  bad?: number;
  /** One in ten is at most this late. */
  good?: number;
  /** Share of runs that are cancelled. */
  cancelled: number;
}

/** Trains hardly ever arrive earlier than this. */
const EARLIEST = -5;
/** Past the worst tenth, one run in ten is later still by about this factor. */
const TAIL = 2.5;
/** Later than this no longer matters for a change. */
const LATEST = 360;

/** Straight lines between the known points of the delay distribution. */
export function delayCurve(f: DelayFigures): DelayCurve {
  const runs = 1 - f.cancelled;
  const at5 = Math.min(f.onTime, runs);
  const at15 = Math.min(Math.max(f.within15, at5), runs);
  // The two shares are the best-tested figures; the others have to fit in.
  const fit = (minutes: number, share: number): [number, number] => {
    const low = minutes >= 15 ? at15 : minutes >= 5 ? at5 : 0;
    const high = minutes <= 5 ? at5 : minutes <= 15 ? at15 : runs;
    return [minutes, Math.min(high, Math.max(low, share * runs))];
  };
  const bad = f.bad ?? 30;
  const points: Array<[number, number]> = [[EARLIEST, 0], [5, at5], [15, at15], fit(Math.max(bad, 16) * TAIL, 0.99), [LATEST, runs]];
  if (f.good !== undefined) points.push(fit(f.good, 0.1));
  if (f.typical !== undefined) points.push(fit(f.typical, 0.5));
  if (f.bad !== undefined) points.push(fit(f.bad, 0.9));
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (let i = 1; i < points.length; i++) points[i][1] = Math.max(points[i][1], points[i - 1][1]);
  return (minutes) => {
    if (minutes <= points[0][0]) return 0;
    const i = points.findIndex(([m]) => m >= minutes);
    if (i < 0) return runs;
    const [m0, p0] = points[i - 1];
    const [m1, p1] = points[i];
    return m1 === m0 ? p1 : p0 + ((p1 - p0) * (minutes - m0)) / (m1 - m0);
  };
}

/**
 * Chance to make a change with `spare` minutes left after walking, if both
 * trains ran to the timetable. Assumes the next train does not wait, and
 * never leaves early.
 */
export function chanceOfChange(arriving: DelayCurve, leaving: DelayCurve, spare: number): number {
  let chance = leaving(0) * arriving(spare);
  for (let late = 1; late <= LATEST; late++) chance += (leaving(late) - leaving(late - 1)) * arriving(spare + late);
  return chance;
}

/** One of the two trains, at the station where the traveller changes. */
export interface ChangeTrain {
  name: string;
  number?: string;
  mode: string;
  stationName: string;
  /** Timetable time of the arrival or departure there (ISO 8601). */
  scheduled: string;
  /** Once it runs: how late it is, and how long until it gets there. */
  now?: { delayMinutes: number; minutesAhead: number };
}

const usualCurve = (u: UsualPunctuality) =>
  delayCurve({ onTime: u.onTime, within15: u.within15, typical: u.typicalDelay, bad: u.badDelay, cancelled: u.cancelledShare ?? 0.03 });
const laterCurve = (l: LaterPunctuality, late: number) =>
  delayCurve({ onTime: l.onTime, within15: l.within15, good: late + l.changeLow, typical: late + l.changeTypical, bad: late + l.changeHigh, cancelled: 0.01 });

/**
 * Tested on 34,000 real changes in November 2026. Before the trip the plain
 * figures were right within a few points. With the first train running they
 * were too gloomy in the upper half; this correction was fitted on the first
 * half of the month and tested on the second.
 */
const RUNNING = { slope: 1.25, shift: 0.15 };

/** Chance (0-1) to change from one train to the other; undefined without past data for either. */
export function oddsOfChange(store: PunctualityStore, arriving: ChangeTrain, leaving: ChangeTrain, walkMinutes: number): number | undefined {
  const curveOf = (t: ChangeTrain) => {
    const usual = store.usual(t);
    const later = usual && t.now && store.later(t.mode, t.now.delayMinutes, t.now.minutesAhead, usual);
    return later ? laterCurve(later, t.now!.delayMinutes) : usual && usualCurve(usual);
  };
  const [first, second] = [curveOf(arriving), curveOf(leaving)];
  if (!first || !second) return undefined;
  const spare = (Date.parse(leaving.scheduled) - Date.parse(arriving.scheduled)) / 60_000 - walkMinutes;
  const chance = chanceOfChange(first, second, spare);
  if (!arriving.now) return chance;
  const q = Math.min(0.99, Math.max(0.01, chance));
  return 1 / (1 + Math.exp(-(RUNNING.slope * Math.log(q / (1 - q)) + RUNNING.shift)));
}

/** Below this a train counts as on time so far. */
const LATE = 6;
/** This close to a stop, a train's delay now says more than its record. */
const SOON_MINUTES = 60;

/** What is known now about a train at a stop, if that beats its past record. */
export function knownNow(realTime: boolean, scheduled: string, predicted: string, now: number): ChangeTrain["now"] {
  if (!realTime) return undefined;
  const delayMinutes = Math.round((Date.parse(predicted) - Date.parse(scheduled)) / 60_000);
  const minutesAhead = Math.max(1, Math.round((Date.parse(predicted) - now) / 60_000));
  return delayMinutes >= LATE || minutesAhead <= SOON_MINUTES ? { delayMinutes, minutesAhead } : undefined;
}

/** Minutes to get from one platform to another when nothing better is known. */
const USUAL_WALK_MINUTES = 5;

/** The change from the user's train to the next one, at the stop where they get off. */
export function changeTo(
  mine: TrainStatus,
  stop: Stopover,
  next: TrainStatus,
  nextStop: Stopover | undefined,
  store: PunctualityStore | undefined,
  now: number,
): NextTrainChange {
  const base = { atStation: stop.stationName, nextTrain: next.name };
  const arrive = { due: stop.scheduledArrival, expected: stop.predictedArrival ?? stop.scheduledArrival };
  const leave = { due: nextStop?.scheduledDeparture, expected: nextStop?.predictedDeparture ?? nextStop?.scheduledDeparture };
  if (!leave.due || !leave.expected) return { ...base, reason: `${next.name} does not stop there` };
  if (stop.cancelled || mine.cancelled || !arrive.due || !arrive.expected) return { ...base, reason: `${mine.name} does not stop there` };
  if (nextStop?.cancelled || next.cancelled) return { ...base, reason: `${next.name} is cancelled there` };
  const at = (t: TrainStatus, due: string, expected: string): ChangeTrain => ({
    name: t.name, number: t.trainNumber, mode: t.mode, stationName: stop.stationName, scheduled: due, now: knownNow(t.realTime, due, expected, now),
  });
  const chance = store && oddsOfChange(store, at(mine, arrive.due, arrive.expected), at(next, leave.due, leave.expected), USUAL_WALK_MINUTES);
  const between = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 60_000);
  return {
    ...base, plannedMinutes: between(arrive.due, leave.due), minutesNow: between(arrive.expected, leave.expected),
    ...(chance !== undefined && { chancePercent: percent(chance) }),
  };
}
