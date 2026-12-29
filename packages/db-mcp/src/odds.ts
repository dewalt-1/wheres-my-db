// How likely is this train to be on time at a stop? Three answers, best
// available first: what became of trains in the same situation (once it is
// running late or under way), how this train usually does, and, where there
// is no history (trams, U-Bahn), how its line is running right now.

import { kindOf, type PunctualityStore, type UsualPunctuality } from "./punctuality.js";
import { lastPassedIndex } from "./line-ahead.js";
import type { OnTimeOdds, Stopover, TrainInArea, TrainStatus, UsualOdds } from "./types.js";

/** Fewer vehicles than this say nothing about a line. */
const MIN_RUNNING = 3;
/** Below this a train not yet under way counts as on time so far. */
const LATE_BEFORE_START = 6;

/** Percent in steps of 5: the data does not support more. */
export function percent(share: number): number {
  return Math.round(share * 20) * 5;
}

const scheduledAt = (s: Stopover) => s.scheduledArrival ?? s.scheduledDeparture;
const delayAt = (s: Stopover) => s.departureDelayMinutes ?? s.arrivalDelayMinutes;

export function usualOdds(store: PunctualityStore, found: UsualPunctuality): UsualOdds {
  return {
    basis: found.basis, runs: found.runs, period: store.period,
    onTimePercent: percent(found.onTime), within15Percent: percent(found.within15),
    typicalDelayMinutes: found.typicalDelay, oneInTenLaterThanMinutes: found.badDelay, cancelledRuns: found.cancelledRuns,
  };
}

/**
 * How late the train is now, and from when. A train standing between two
 * stops still shows the delay of the last one, so two later facts count too:
 * it is at least as late as "now minus the time it was due at the next
 * stop", and the operator's own estimate for that stop.
 */
export function delayNow(status: TrainStatus, now: number): { minutes: number; since: string; underWay: boolean } | undefined {
  if (!status.realTime) return undefined;
  const stops = status.stopovers;
  const last = lastPassedIndex(stops, now);
  const from = stops[Math.max(0, last)];
  const since = from && scheduledAt(from);
  if (!since) return undefined;
  let minutes = delayAt(from) ?? 0;
  const next = last >= 0 ? stops[last + 1] : undefined;
  const due = next && scheduledAt(next);
  if (next && due) minutes = Math.max(minutes, next.arrivalDelayMinutes ?? 0, Math.floor((now - Date.parse(due)) / 60_000));
  return { minutes, since, underWay: last >= 0 };
}

export function onTimeOdds(status: TrainStatus, targetIndex: number, store: PunctualityStore, now: number): OnTimeOdds {
  const stop = status.stopovers[targetIndex];
  const scheduled = stop && scheduledAt(stop);
  if (!stop || !scheduled) return { status: "unknown", reason: "No timetable time at this stop" };
  const atStation = stop.stationName;
  if (status.cancelled || stop.cancelled) return { status: "unknown", atStation, reason: "The train does not stop there" };
  if (targetIndex <= lastPassedIndex(status.stopovers, now)) return { status: "unknown", atStation, reason: "The train has already left that stop" };
  if (!kindOf(status.mode)) return { status: "unknown", atStation, reason: "No history for this kind of transport" };

  const found = store.usual({ name: status.name, number: status.trainNumber, mode: status.mode, stationName: atStation, scheduled });
  const usual = found && usualOdds(store, found);
  const late = delayNow(status, now);
  if (late && (late.underWay || late.minutes >= LATE_BEFORE_START)) {
    const minutesAhead = Math.round((Date.parse(scheduled) - Date.parse(late.since)) / 60_000);
    const later = store.later(status.mode, late.minutes, minutesAhead, found);
    if (later) {
      return {
        status: "running", atStation, usual,
        running: {
          delayNowMinutes: late.minutes, minutesAhead, cases: later.cases,
          onTimePercent: percent(later.onTime), within15Percent: percent(later.within15),
          likelyDelayMinutes: { low: Math.max(0, late.minutes + later.changeLow), high: Math.max(0, late.minutes + later.changeHigh) },
        },
      };
    }
  }
  return usual ? { status: "usual", atStation, usual } : { status: "unknown", atStation, reason: "No history for this train" };
}

/** Every vehicle of the same line on the road now, for transport without history. */
export function lineNow(status: TrainStatus, atStation: string, vehicles: TrainInArea[]): OnTimeOdds {
  const same = vehicles.filter((v) => v.trainName === status.name && v.mode === status.mode && v.realTime);
  if (same.length < MIN_RUNNING) {
    return { status: "unknown", atStation, reason: "No history for this kind of transport, and too few vehicles of this line have live data now" };
  }
  return {
    status: "line-now", atStation,
    lineNow: { running: same.length, onTime: same.filter((v) => v.delayMinutes <= 5).length, worstDelayMinutes: Math.max(...same.map((v) => v.delayMinutes)) },
  };
}
