// Plain-text, metro-style diagrams. Text is the one format every client can
// show: terminal agents, desktop apps and plain chat windows alike. Tools
// attach these to their results so the agent can paste them verbatim.

import { describeLineAhead } from "./line-ahead.js";
import { routeChanges } from "./route-changes.js";
import { describeSources } from "./second-source.js";
import { describeTimeLoss } from "./time-loss.js";
import type {
  Culprit,
  JourneyOption,
  LineAhead,
  NextTrainChange,
  OnTimeOdds,
  RouteCountries,
  SourcesDisagree,
  TimeLoss,
  TrainInArea,
  TrainNotices,
  TrainStatus,
} from "./types.js";

const NAME_WIDTH = 30;
const TRACK_WIDTH = 9;
const MAX_LATE_TRAINS = 12;

const clock = new Intl.DateTimeFormat("de-DE", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Berlin",
});

function hhmm(iso: string | undefined): string {
  if (!iso) return "     ";
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? "     " : clock.format(ms);
}

function fit(text: string, width: number): string {
  const short = text.length > width ? `${text.slice(0, width - 1)}…` : text;
  return short.padEnd(width);
}

function delayLabel(minutes: number | undefined): string {
  if (minutes === undefined) return "";
  if (minutes >= 1) return `+${minutes} min`;
  if (minutes <= -1) return `${minutes} min`;
  return "on time";
}

/** Whole sentences, up to about 220 characters. */
function brief(text: string): string {
  let out = "";
  for (const sentence of text.match(/(?:[^.]|\.(?=\S))+\.?\s*/g) ?? [text]) {
    if (out && out.length + sentence.length > 220) break;
    out += sentence;
  }
  return out.trim();
}

const chance = (p: number) => (p < 5 ? "under 5%" : p > 95 ? "over 95%" : `about ${p}%`);

function oddsLines(o: OnTimeOdds): string[] {
  const out: string[] = [];
  if (o.running) {
    const { delayNowMinutes: d, likelyDelayMinutes: r } = o.running;
    const state = d >= 1 ? `${d} min late now` : "on time so far";
    out.push(` • ${state}: ${chance(o.running.onTimePercent)} to be there within 5 min, ${chance(o.running.within15Percent)} within 15 min`);
    out.push(` • Most likely ${r.low === r.high ? `+${r.low}` : `+${r.low} to +${r.high}`} min there (8 in 10 trains in this situation)`);
  }
  if (o.usual) {
    const u = o.usual;
    const what = u.basis === "train" ? `${u.runs} runs of this train` : u.basis === "line" ? "this line at this station" : "all trains of this kind";
    out.push(` • Usually: ${chance(u.onTimePercent)} within 5 min, ${chance(u.within15Percent)} within 15 min (${what}, ${u.period})`);
    if (!o.running && u.oneInTenLaterThanMinutes !== undefined) {
      const cancelled = u.cancelledRuns ? `; cancelled ${u.cancelledRuns} of ${u.runs} times` : "";
      out.push(` • 1 run in 10 is ${u.oneInTenLaterThanMinutes}+ min late${cancelled}`);
    }
  }
  if (o.lineNow) {
    out.push(` • Right now ${o.lineNow.onTime} of ${o.lineNow.running} on this line are within 5 min, the worst +${o.lineNow.worstDelayMinutes} min (no past data for this kind of transport)`);
  }
  return out;
}

/** The search for the train that holds the user's train up, as bullet lines. */
function culpritLines(c: Culprit): string[] {
  if (c.status === "not-checked") return [];
  const out: string[] = [];
  if (c.dbReason) out.push(` • DB's reason: ${c.dbReason}`);
  for (const t of c.candidates ?? []) {
    const late = t.evidence.includes("running late") || t.delayMinutes >= 1 ? `+${t.delayMinutes} min, ` : "";
    out.push(` • ${t.confidence === "likely" ? "Likely" : "Possibly"} ${t.trainName}, ${t.where}: ${late}${t.evidence.join(", ")}`);
  }
  if (c.status === "none-found") out.push(" • No train ahead could be identified as the cause");
  if (c.queuedBehind?.length) out.push(` • Also late, but left after it: ${c.queuedBehind.join(", ")}`);
  for (const f of c.otherFaults ?? []) out.push(` • Fault on the same line, direction unknown: ${f}`);
  for (const n of c.notices ?? []) out.push(` • DB notice on this line (${n.stations[0]}): ${brief(n.text)}`);
  return out;
}

function changeLine(c: NextTrainChange): string {
  const what = `Your change${c.atStation ? ` at ${c.atStation}` : ""} to ${c.nextTrain}`;
  if (c.minutesNow === undefined) return `${what}: ${c.reason ?? "unknown"}.`;
  const gap = c.minutesNow >= 0 ? `${c.minutesNow} min as it looks now` : `it leaves ${-c.minutesNow} min before you arrive, as it looks now`;
  return `${what}: ${gap} (${c.plannedMinutes} planned)${c.chancePercent === undefined ? "" : `, ${chance(c.chancePercent)} you make it`}.`;
}

/** Journey options, each as a vertical line: ● start, ◇ change, ○ arrival. */
export function renderJourneys(options: JourneyOption[]): string {
  const row = (marker: string, name: string, rest: string) => ` ${marker}  ${fit(name, NAME_WIDTH)} ${rest}`.trimEnd();
  const late = (live: boolean, minutes: number) => (live && minutes >= 1 ? `  +${minutes} min` : "");
  return options
    .map((option, n) => {
      const rides = option.legs.filter((l) => l.tripId !== undefined);
      if (rides.length === 0) return `${n + 1}) on foot`;
      const first = rides[0];
      const end = rides[rides.length - 1];
      const changes = rides.length - 1;
      const count = changes === 0 ? "direct" : `${changes} change${changes > 1 ? "s" : ""}`;
      const lines = [`${n + 1}) ${hhmm(first.scheduledDeparture)} → ${hhmm(end.scheduledArrival)}, ${count}`];
      rides.forEach((ride, i) => {
        if (i === 0) {
          lines.push(row("●", ride.from.name, `${hhmm(ride.scheduledDeparture)}${late(ride.realTime, ride.departureDelayMinutes)}`));
        } else {
          const before = rides[i - 1];
          const change = option.changes?.[i - 1];
          const odds = change?.chancePercent === undefined ? "" : `: ${chance(change.chancePercent)} you make it`;
          lines.push(row("◇", before.to.name, `${hhmm(before.predictedArrival)} → ${hhmm(ride.predictedDeparture)}, ${change?.minutes ?? "?"} min to change${odds}`));
          if (change?.ifMissed) {
            const { trains, laterMinutes } = change.ifMissed;
            lines.push(` │  if you miss it: ${trains.join(" + ")}, ${laterMinutes >= 1 ? `${laterMinutes} min later` : "no later"} at ${end.to.name}`);
          }
        }
        const usual = ride.usual ? ` (usually within 5 min: ${chance(ride.usual.onTimePercent)})` : "";
        lines.push(` │  ${ride.trainName}${ride.cancelled ? " ✕ cancelled" : usual}`);
      });
      lines.push(row("○", end.to.name, `${hhmm(end.scheduledArrival)}${late(end.realTime, end.arrivalDelayMinutes)}`));
      return lines.join("\n");
    })
    .join("\n\n");
}

/** What the checks found, drawn around the route. */
export interface StripExtras {
  timeLoss?: TimeLoss;
  sourcesDisagree?: SourcesDisagree;
  change?: NextTrainChange;
  notices?: TrainNotices;
  lineAhead?: LineAhead;
  countries?: RouteCountries;
  culprit?: Culprit;
  odds?: OnTimeOdds;
}

/**
 * One train's route as a vertical line: ● stops already passed, ○ stops
 * ahead, ▼ where the train is now, with the delay at every stop.
 */
export function renderTrainStrip(
  status: TrainStatus,
  now: number = Date.now(),
  boardingStopIndex?: number,
  { timeLoss, sourcesDisagree, change, notices, lineAhead, countries, culprit, odds }: StripExtras = {},
): string {
  const lines: string[] = [];
  const liveNote = status.realTime ? "live" : "timetable only, no live data";
  lines.push(`${status.name} → ${status.headsign}  (${liveNote})`);
  if (status.cancelled) lines.push("✕ this run is cancelled");
  const changes = routeChanges(status, boardingStopIndex);
  const yourStop = boardingStopIndex === undefined ? undefined : status.stopovers[boardingStopIndex]?.stationName;
  if (changes.boardingStopCancelled) lines.push(`✕ Your stop is cancelled: this train does not stop at ${yourStop}`);
  if (changes.startsAt) lines.push(`✕ Starts at ${changes.startsAt}, not at ${status.stopovers[0].stationName}`);
  if (changes.endsEarlyAt) lines.push(`✕ Ends early at ${changes.endsEarlyAt}, not at ${changes.plannedEnd}`);
  const skipped = changes.skippedStops.filter((name) => name !== yourStop);
  if (skipped.length > 0) {
    lines.push(`✕ Skips ${skipped.slice(0, 4).join(", ")}${skipped.length > 4 ? ` and ${skipped.length - 4} more` : ""}`);
  }
  if (timeLoss) lines.push(...describeTimeLoss(timeLoss));
  if (sourcesDisagree) lines.push(describeSources(sourcesDisagree));
  if (change) lines.push(changeLine(change));

  const passed = status.stopovers.map((stop) => {
    const leftAt = stop.predictedDeparture ?? stop.predictedArrival;
    return leftAt !== undefined && Date.parse(leftAt) <= now;
  });
  const lastPassed = passed.lastIndexOf(true);

  status.stopovers.forEach((stop, i) => {
    const marker = stop.cancelled ? "✕" : passed[i] ? "●" : "○";
    const time = hhmm(stop.scheduledDeparture ?? stop.scheduledArrival);
    const delay = delayLabel(stop.arrivalDelayMinutes ?? stop.departureDelayMinutes);
    const notes: string[] = [];
    if (stop.cancelled) notes.push("stop cancelled");
    // Only the current platform is shown. The feed's "scheduled" platform is
    // often an internal code (e.g. 88, 89), so a "changed from" claim would
    // raise false alarms.
    if (i === boardingStopIndex && stop.cancelled) {
      notes.push("← your stop");
    } else if (i === boardingStopIndex) {
      if (stop.track) notes.push(`platform ${stop.track}`);
      notes.push("← you board here");
    }
    const row = ` ${marker}  ${fit(stop.stationName, NAME_WIDTH)} ${time}  ${delay.padEnd(8)} ${notes.join(", ")}`;
    lines.push(row.trimEnd());
    if (i === lastPassed && i < status.stopovers.length - 1 && status.realTime) {
      lines.push(" ▼  train is around here");
    }
  });

  if (lastPassed === -1) lines.push("(not departed yet)");
  const ahead = lineAhead ? describeLineAhead(lineAhead) : undefined;
  if (ahead) lines.push("", ahead);
  const chances = odds ? oddsLines(odds) : [];
  if (chances.length > 0) lines.push("", `How likely on time at ${odds?.atStation}:`, ...chances);
  if (notices?.status === "ok" && notices.notices && notices.notices.length > 0) {
    lines.push("", `DB notices at ${notices.station}:`);
    for (const n of notices.notices) lines.push(` • ${n.text}`);
  }
  const why = culprit ? culpritLines(culprit) : [];
  if (why.length > 0) lines.push("", "What may be holding it up:", ...why);
  for (const part of countries?.status === "crosses-border" ? countries.abroad ?? [] : []) {
    const stretch = part.stops.length > 1 ? `${part.stops[0]} → ${part.stops[part.stops.length - 1]}` : part.stops[0];
    lines.push("", `Outside Germany: ${stretch} (${part.countryName}). German sources have no disruption notices there.`);
  }
  return lines.join("\n");
}

/**
 * Late trains as one line each: the two stops the train is between, joined
 * by a track with ▶ at the train's estimated position. Takes every late
 * train, worst first, and draws the first dozen.
 */
export function renderLateTrains(
  trains: TrainInArea[],
  summary: { trainsChecked: number; leftOut?: string[] },
): string {
  const losing = trains.filter((t) => t.losingTime).length;
  const lines = [
    `${trains.length} of ${summary.trainsChecked} trains late, ${losing} losing time`,
  ];
  if (summary.leftOut) lines.push("Trams and U-Bahn are left out: too many in this area. A smaller radius shows them.");
  if (trains.length === 0) return lines.join("\n");

  for (const train of trains.slice(0, MAX_LATE_TRAINS)) {
    const at = Math.min(TRACK_WIDTH - 1, Math.floor(train.progress * TRACK_WIDTH));
    const track = `${"━".repeat(at)}▶${"━".repeat(TRACK_WIDTH - 1 - at)}`;
    const delay = `+${train.delayMinutes}`.padStart(5);
    const flag = [train.losingTime ? "⚠ losing time" : "", train.feedsDisagree ? "⚠ feeds disagree" : ""]
      .filter(Boolean)
      .map((f) => `  ${f}`)
      .join("");
    lines.push(
      `${delay} min  ${fit(train.trainName, 14)} ${train.fromStation} ●${track}○ ${train.toStation}${flag}`,
    );
  }
  if (trains.length > MAX_LATE_TRAINS) {
    lines.push(`… and ${trains.length - MAX_LATE_TRAINS} more`);
  }
  return lines.join("\n");
}
