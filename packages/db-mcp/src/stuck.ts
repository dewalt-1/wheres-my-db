// Is the user's train standing still right now? No source says so outright.
// What gives it away is its expected time: while a train stands, every new
// estimate is later than the last one. That takes two looks a few minutes
// apart, so the server remembers what earlier looks said. One look alone can
// only show that the train has lost time on this stretch.

import { LRUCache } from "lru-cache";
import { lastPassedIndex } from "./line-ahead.js";
import type { Stopover, StuckSigns, TrainStatus } from "./types.js";

/** Looks "stuck": this much later than at an earlier look, at half a minute per minute or faster. */
const SLIP_MINUTES = 5;
const SLIP_RATE = 0.5;
/** Looks closer together than this mostly show the source catching up. */
const MIN_GAP_MINUTES = 4;
/** Older looks say nothing about now. */
const MAX_GAP_MINUTES = 60;

/** "Losing time": this much longer than planned on one stretch or at one platform. */
const OVERDUE_MINUTES = 5;
/** Or expected to lose this much there: the same limit as `likelyStuck` in the area list. */
const LOSING_MINUTES = 10;

const MINUTE = 60_000;
const clock = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
const ms = (iso: string | undefined) => Date.parse(iso ?? "");

type Times = Pick<Stopover, "predictedArrival" | "predictedDeparture">;
interface Look {
  at: number;
  stops: Times[];
}

/** What earlier looks at a train expected at each stop. Kept only while the server runs. */
export class EstimateMemory {
  private readonly trips = new LRUCache<string, Look[]>({ max: 200 });

  /** The earlier looks, oldest first; remembers this one for next time. */
  add(status: TrainStatus, now: number): Look[] {
    const earlier = (this.trips.get(status.tripId) ?? []).filter((l) => now - l.at <= MAX_GAP_MINUTES * MINUTE);
    const stops = status.stopovers.map(({ predictedArrival, predictedDeparture }) => ({ predictedArrival, predictedDeparture }));
    this.trips.set(status.tripId, [...earlier, { at: now, stops }]);
    return earlier;
  }
}

/** How far the time at one stop moved since earlier looks, if it is still moving. */
function slipOf(looks: Look[], stop: number, event: keyof Times, expected: string, now: number): StuckSigns["slipped"] {
  const slips = looks
    .map((l) => ({ at: l.at, from: l.stops[stop]?.[event] ?? "", gap: (now - l.at) / MINUTE }))
    .map((l) => ({ ...l, minutes: Math.round((ms(expected) - ms(l.from)) / MINUTE) }))
    .filter((l) => l.gap >= MIN_GAP_MINUTES && Number.isFinite(l.minutes));
  const moving = (l: { minutes: number; gap: number }) => l.minutes >= l.gap * SLIP_RATE;
  const latest = slips[slips.length - 1];
  // Compared with the latest look first: an arrival that holds still again
  // means the train is moving, however much it slipped before.
  if (!latest || !moving(latest)) return undefined;
  const first = slips.find((l) => l.minutes >= SLIP_MINUTES && moving(l));
  return first && { from: first.from, to: expected, minutes: first.minutes, inMinutes: Math.round(first.gap) };
}

export function stuckSigns(status: TrainStatus, now: number, memory: EstimateMemory): StuckSigns {
  if (!status.realTime) return { status: "not-checked", reason: "No live data for this train" };
  const looks = memory.add(status, now);
  const stops = status.stopovers;
  const passed = lastPassedIndex(stops, now);
  const last = stops.map((s, i) => i <= passed && !s.cancelled).lastIndexOf(true);
  const next = stops.findIndex((s, i) => i > passed && !s.cancelled);
  const from = stops[last];
  const to = stops[next];
  if (status.cancelled || !from || !to?.predictedArrival) return { status: "not-checked", reason: "The train is not under way" };

  const standing = ms(to.predictedArrival) <= now && to.predictedDeparture !== undefined;
  const event = standing ? "predictedDeparture" : "predictedArrival";
  const expected = to[event]!;
  // How long it has been here, against the timetable. At a platform it also
  // has to wait for its departure time, so being early is not being held.
  const since = standing ? Math.max(ms(to.predictedArrival), ms(to.scheduledArrival)) : ms(from.predictedDeparture ?? from.predictedArrival);
  const planned = standing
    ? ms(to.scheduledDeparture) - ms(to.scheduledArrival)
    : ms(to.scheduledArrival) - ms(from.scheduledDeparture ?? from.scheduledArrival);
  const minutesOnStretch = Math.floor((now - since) / MINUTE);
  const plannedMinutes = Math.round(planned / MINUTE);
  const losingMinutes = Math.round((ms(expected) - since - planned) / MINUTE);

  // Cancelled stops in between mean a detour: longer, not slower.
  const detour = next !== last + 1;
  const overdue = !detour && minutesOnStretch - plannedMinutes >= OVERDUE_MINUTES;
  const losing = !detour && losingMinutes >= LOSING_MINUTES;
  const slipped = slipOf(looks, next, event, expected, now);
  if (!overdue && !losing && !slipped) return { status: "no-sign" };
  return {
    status: slipped ? "looks-stuck" : "losing-time",
    where: standing ? `at ${to.stationName}` : `between ${from.stationName} and ${to.stationName}`,
    lastStop: from.stationName,
    nextStop: to.stationName,
    standing,
    ...(slipped && { slipped }),
    ...(overdue && { minutesOnStretch, plannedMinutes }),
    ...(losing && { losingMinutes }),
  };
}

/** Lines for the text diagram. */
export function describeStuck(s: StuckSigns): string[] {
  if (s.status !== "looks-stuck" && s.status !== "losing-time") return [];
  const stuck = s.status === "looks-stuck";
  const time = (iso: string) => clock.format(Date.parse(iso));
  const out = [`⚠ ${stuck ? "Looks stuck or crawling" : "Losing time"} ${s.where}:`];
  if (s.slipped) {
    out.push(` • Its ${s.standing ? "departure from" : "arrival at"} ${s.nextStop} slipped from ${time(s.slipped.from)} to ${time(s.slipped.to)} in the last ${s.slipped.inMinutes} min`);
  }
  if (s.minutesOnStretch !== undefined) {
    out.push(
      s.standing
        ? ` • Standing there for ${s.minutesOnStretch} min; the timetable gives ${s.plannedMinutes} min`
        : ` • Left ${s.lastStop} ${s.minutesOnStretch} min ago; the timetable gives ${s.plannedMinutes} min to ${s.nextStop}`,
    );
  } else if (s.losingMinutes !== undefined) {
    out.push(` • Expected to lose ${s.losingMinutes} min here`);
  }
  out.push(stuck ? " • Don't rely on the official times until they stop moving" : " • One look can't tell if it's standing still: ask again in 5 minutes");
  return out;
}
