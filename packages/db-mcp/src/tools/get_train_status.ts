import { z } from "zod";
import type { TransitousClient } from "../clients/transitous.js";
import type { DbTimetablesClient } from "../clients/db-timetables.js";
import { dhidOf, type OpenBoardsClient } from "../clients/open-boards.js";
import { lineNow, onTimeOdds } from "../odds.js";
import { kindOf, type PunctualityStore } from "../punctuality.js";
import { routeChanges } from "../route-changes.js";
import { findCulprit, MIN_DELAY_TO_EXPLAIN, orderOf, orderOnBoard, trainsOnStretch } from "../culprit.js";
import { ProviderError } from "../errors.js";
import { trainMapUrl } from "../map-link.js";
import { renderTrainStrip } from "../render.js";
import { analyseLineAhead, boxAround, lastPassedIndex, sameStop, stretchAhead } from "../line-ahead.js";
import { changeTo } from "../connection.js";
import { compareSources, otherRecordOf } from "../second-source.js";
import { EstimateMemory, timeLoss } from "../time-loss.js";
import type {
  Culprit,
  LineAhead,
  NextTrainChange,
  Notice,
  OnTimeOdds,
  RouteChanges,
  RouteCountries,
  SourcedResponse,
  SourcesDisagree,
  Stopover,
  TimeLoss,
  TrainInArea,
  TrainNotices,
  TrainStatus,
} from "../types.js";

/** Optional DB sources; absent when no DB API key is configured. */
export type NoticeSource = Pick<OpenBoardsClient, "getNoticesForTrain" | "getBoard"> & {
  /**
   * DB's older Timetables API also covers DB trains at stations abroad.
   * Works only with keys subscribed before November 2026; DB plans to switch
   * it off in mid-2027. Remove then.
   */
  legacy?: Pick<DbTimetablesClient, "getNoticesForTrain">;
};

export type TrainStatusResult = TrainStatus & {
  /** Signs that the train stands still or crawls right now. Needs no DB key. */
  timeLoss: TimeLoss;
  /** Set when two sources differ by 10+ minutes where the user gets off or boards. */
  sourcesDisagree?: SourcesDisagree;
  /** The user's change to the train given as nextTripId. */
  change?: NextTrainChange;
  /** How likely the train is on time where the user boards or gets off. */
  odds: OnTimeOdds;
  /** Cancelled stops: is the user's one, does the train end early? */
  routeChanges: RouteChanges;
  /** DB notices at the user's boarding stop (delay reasons, catering, etc.). */
  boardingNotices: TrainNotices;
  /** Your train checked against trains ahead on its route. Needs no DB key. */
  lineAhead: LineAhead;
  /** The part of the route ahead that is outside Germany. Needs no DB key. */
  countries: RouteCountries;
  /** Which train may be holding this one up. Better with a DB key, works without. */
  culprit: Culprit;
};

type TrainSource = Pick<TransitousClient, "getTrainStatus"> &
  Partial<Pick<TransitousClient, "getTrainsInArea" | "countryAt">>;

const COUNTRY_NAMES: Readonly<Record<string, string>> = {
  AT: "Austria", BE: "Belgium", CH: "Switzerland", CZ: "Czechia", DK: "Denmark",
  FR: "France", IT: "Italy", LU: "Luxembourg", NL: "the Netherlands", PL: "Poland",
};

/** Stops still ahead: from the last stop the train left (it may sit just past it). */
function stopsAhead(status: TrainStatus, now: number): number[] {
  const first = Math.max(0, lastPassedIndex(status.stopovers, now));
  return status.stopovers.map((_, i) => i).filter((i) => i >= first);
}

/**
 * Country of each stop ahead. Every few stops are checked first; only if one
 * is outside Germany are all of them checked, which keeps lookups low.
 */
async function lookUpCountries(client: TrainSource, status: TrainStatus, now: number): Promise<{ countries: RouteCountries }> {
  const byStop = new Map<number, string>();
  if (!client.countryAt) return { countries: { status: "not-checked", reason: "Country lookup unavailable" } };
  const ahead = stopsAhead(status, now);
  const lookUp = async (indexes: number[]) => {
    for (const i of indexes) {
      if (byStop.has(i)) continue;
      const stop = status.stopovers[i];
      const country = await client.countryAt!(stop.lat, stop.lon);
      if (country) byStop.set(i, country);
    }
  };
  try {
    const sample = ahead.filter((_, n) => n % 4 === 0 || n === ahead.length - 1);
    await lookUp(sample);
    if ([...byStop.values()].some((c) => c !== "DE")) await lookUp(ahead);
  } catch (err) {
    if (err instanceof ProviderError) return { countries: { status: "not-checked", reason: err.message } };
    throw err;
  }
  const abroad: NonNullable<RouteCountries["abroad"]> = [];
  for (const i of ahead) {
    const country = byStop.get(i);
    if (!country || country === "DE") continue;
    const last = abroad[abroad.length - 1];
    const name = status.stopovers[i].stationName;
    if (last && last.country === country) last.stops.push(name);
    else abroad.push({ country, countryName: COUNTRY_NAMES[country] ?? country, stops: [name] });
  }
  return {
    countries: abroad.length > 0 ? { status: "crosses-border", abroad } : { status: "germany-only" },
  };
}

/** At most this many trains and DB boards are looked up to find a culprit. */
const MAX_SUSPECTS = 5;
const MAX_BOARDS = 4;

/** Never breaks the train answer: any failure becomes "not-checked". */
async function lookUpCulprit(
  client: TrainSource,
  notices: NoticeSource | undefined,
  status: TrainStatus,
  now: number,
): Promise<Culprit> {
  if (!client.getTrainsInArea) return { status: "not-checked", reason: "Area data unavailable" };
  if (!DB_MODES.has(status.mode)) return { status: "not-checked", reason: "Only checked for trains" };
  if (!status.realTime) return { status: "not-checked", reason: "No live data for this train" };
  const last = lastPassedIndex(status.stopovers, now);
  const next = last + 1;
  if (last < 0 || next >= status.stopovers.length) return { status: "not-checked", reason: "The train is not under way" };
  const nextStop = status.stopovers[next];
  const delayMinutes = nextStop.arrivalDelayMinutes ?? nextStop.departureDelayMinutes ?? 0;
  if (delayMinutes < MIN_DELAY_TO_EXPLAIN) return { status: "not-checked", reason: "Not late enough to look for a cause" };
  if (!status.path || status.path.length < 2) return { status: "not-checked", reason: "No route line for this train" };
  const mine = status.stopovers[last];
  try {
    const onStretch = trainsOnStretch(status, last, next, await client.getTrainsInArea(boxAround([mine, nextStop], 8)));
    const worst = [...onStretch]
      .sort((a, b) => Number(b.losingTime) - Number(a.losingTime) || b.delayMinutes - a.delayMinutes)
      .slice(0, MAX_SUSPECTS);
    const suspects = await Promise.all(
      worst.map(async (train) => {
        const other = await client.getTrainStatus(train.tripId).catch((err) => {
          if (err instanceof ProviderError) return undefined;
          throw err;
        });
        return { train, number: other?.trainNumber, order: orderOf(mine, other) };
      }),
    );
    const { boards, ownReasons } = await lookUpDbCauses(notices, status, mine, nextStop, onStretch, now);
    // DB's recorded departures at the last stop beat the other source's.
    const atMine = boards[0]?.station === mine.stationName ? boards[0].trains : [];
    const ordered = suspects.map((s) => ({
      ...s,
      order: (status.trainNumber && s.number && orderOnBoard(atMine, status.trainNumber, s.number)) || s.order,
    }));
    return findCulprit({ delayMinutes, mode: status.mode, suspects: ordered, boards, ownReasons });
  } catch (err) {
    if (err instanceof ProviderError) return { status: "not-checked", reason: err.message };
    throw err;
  }
}

/** DB boards along the stretch and DB's reasons for this train; empty without a key or on failure. */
async function lookUpDbCauses(
  notices: NoticeSource | undefined,
  status: TrainStatus,
  mine: Stopover,
  nextStop: Stopover,
  onStretch: TrainInArea[],
  now: number,
): Promise<{ boards: Array<{ station: string; trains: Awaited<ReturnType<NoticeSource["getBoard"]>> }>; ownReasons: string[] }> {
  if (!notices) return { boards: [], ownReasons: [] };
  const quiet = async <T>(work: Promise<T>): Promise<T | undefined> =>
    work.catch((err) => {
      if (err instanceof ProviderError) return undefined;
      throw err;
    });
  // Stations the train passes on this stretch, taken from local trains on it.
  const stations = new Map<string, string>();
  for (const s of [
    { id: mine.stationId, name: mine.stationName },
    // Furthest along first: that is where a train waiting before the next stop is.
    ...[...onStretch]
      .sort((a, b) => Math.hypot(a.fromLat - nextStop.lat, a.fromLon - nextStop.lon) - Math.hypot(b.fromLat - nextStop.lat, b.fromLon - nextStop.lon))
      .map((t) => ({ id: t.fromStopId ?? "", name: t.fromStation })),
    { id: nextStop.stationId, name: nextStop.stationName },
  ]) {
    const dhid = dhidOf(s.id);
    if (dhid && !stations.has(dhid)) stations.set(dhid, s.name);
  }
  // Back to shortly before this train left its last stop.
  const left = Date.parse(mine.predictedDeparture ?? mine.predictedArrival ?? "");
  const from = Math.min(now - 60 * 60_000, (Number.isNaN(left) ? now : left) - 30 * 60_000);
  const boards = await Promise.all(
    [...stations].slice(0, MAX_BOARDS).map(async ([dhid, station]) => ({
      station,
      trains: (await quiet(notices.getBoard(dhid, from, now + 30 * 60_000))) ?? [],
    })),
  );
  const number = status.trainNumber;
  const reasons = (found: { notices: Notice[] } | null | undefined) =>
    (found?.notices ?? []).filter((n) => n.kind === "delay-reason").map((n) => n.text);
  let ownReasons: string[] = [];
  if (number) {
    // The newest reason sits at the next stop, which may be abroad.
    ownReasons = notices.legacy
      ? reasons(await quiet(notices.legacy.getNoticesForTrain(nextStop.stationName, number, nextStop.scheduledArrival ?? nextStop.scheduledDeparture)))
      : [];
    if (ownReasons.length === 0) {
      ownReasons = reasons(
        await quiet(notices.getNoticesForTrain(mine, number, mine.scheduledDeparture ?? new Date(now).toISOString(), mine.predictedDeparture)),
      );
    }
  }
  return { boards, ownReasons };
}

/** The stop an answer is about: the user's, if the train still has to get there, else the last one it serves. */
function stopThatMatters(status: TrainStatus, wanted: number | undefined, now: number): number | undefined {
  const last = lastPassedIndex(status.stopovers, now);
  if (wanted !== undefined && wanted > last) return wanted;
  return status.stopovers.map((s, i) => (s.cancelled ? -1 : i)).filter((i) => i > last).pop();
}

/**
 * Check the trains ahead, and this train's own record from a second source
 * if there is one. Failures never break the train answer.
 */
async function lookUpAhead(
  client: TrainSource,
  status: TrainStatus,
  boarding: number | undefined,
  matters: number | undefined,
  now: number,
): Promise<{ lineAhead: LineAhead; sourcesDisagree?: SourcesDisagree }> {
  const notChecked = (reason: string) => ({ lineAhead: { status: "not-checked" as const, reason } });
  if (!client.getTrainsInArea) return notChecked("Area data unavailable");
  if (!status.realTime) return notChecked("No live data for this train");
  const last = lastPassedIndex(status.stopovers, now);
  // Estimate for the stop where the user boards; without one, or once on
  // board, for the next stop.
  const target = boarding !== undefined && boarding > last ? boarding : last + 1;
  if (target >= status.stopovers.length) return notChecked("The run is over");
  if (status.stopovers[target].cancelled) return notChecked("The train does not stop there");
  try {
    const others = await client.getTrainsInArea(boxAround(stretchAhead(status, target, now)));
    const lineAhead = analyseLineAhead(status, target, others, now);
    const otherId = otherRecordOf(status.tripId, others);
    if (!otherId || matters === undefined) return { lineAhead };
    const other = await client.getTrainStatus(otherId).catch((err) => {
      if (err instanceof ProviderError) return undefined;
      throw err;
    });
    return { lineAhead, sourcesDisagree: other && compareSources(status, other, matters) };
  } catch (err) {
    if (err instanceof ProviderError) return notChecked(err.message);
    throw err;
  }
}

async function lookUpChange(
  client: TrainSource,
  store: PunctualityStore | undefined,
  status: TrainStatus,
  exit: number | undefined,
  nextTripId: string | undefined,
  now: number,
): Promise<NextTrainChange | undefined> {
  if (nextTripId === undefined) return undefined;
  if (exit === undefined) return { nextTrain: "the next train", reason: `${status.name} does not stop at the station given` };
  const stop = status.stopovers[exit];
  try {
    const next = await client.getTrainStatus(nextTripId);
    // A ring line comes by several times: the pass closest to the change.
    const apart = (s: Stopover) => Math.abs(Date.parse(s.scheduledDeparture ?? "") - Date.parse(stop.scheduledArrival ?? "")) || Infinity;
    const [there] = next.stopovers.filter((s) => sameStop(s, stop)).sort((a, b) => apart(a) - apart(b));
    return changeTo(status, stop, next, there, store, now);
  } catch (err) {
    if (err instanceof ProviderError) return { atStation: stop.stationName, nextTrain: "the next train", reason: err.message };
    throw err;
  }
}

/** Vehicles of a tram or U-Bahn line are spread over a city. */
const CITY_KM = 15;

async function lookUpOdds(
  client: TrainSource,
  store: PunctualityStore | undefined,
  status: TrainStatus,
  index: number | undefined,
  now: number,
): Promise<OnTimeOdds> {
  const stop = index === undefined ? undefined : status.stopovers[index];
  if (index === undefined || !stop) return { status: "unknown", reason: "The run is over" };
  if (kindOf(status.mode)) {
    return store ? onTimeOdds(status, index, store, now) : { status: "unknown", atStation: stop.stationName, reason: "No punctuality data installed" };
  }
  if (!client.getTrainsInArea) return { status: "unknown", atStation: stop.stationName, reason: "Area data unavailable" };
  try {
    return lineNow(status, stop.stationName, await client.getTrainsInArea(boxAround([stop], CITY_KM)));
  } catch (err) {
    if (err instanceof ProviderError) return { status: "unknown", atStation: stop.stationName, reason: err.message };
    throw err;
  }
}

/** Modes DB's timetable data covers; trams, U-Bahn and buses are not in it. */
const DB_MODES = new Set(["HIGHSPEED_RAIL", "LONG_DISTANCE", "NIGHT_RAIL", "REGIONAL_FAST_RAIL", "REGIONAL_RAIL", "SUBURBAN"]);

/** A stop further than this from the given point is not the user's stop. */
const MAX_BOARDING_DISTANCE_KM = 2;

const Input = z
  .object({
    tripId: z.string().min(1),
    boardLat: z.number().min(-90).max(90).optional(),
    boardLon: z.number().min(-180).max(180).optional(),
    exitLat: z.number().min(-90).max(90).optional(),
    exitLon: z.number().min(-180).max(180).optional(),
    nextTripId: z.string().min(1).optional(),
  })
  .refine((v) => (v.boardLat === undefined) === (v.boardLon === undefined), {
    message: "boardLat and boardLon must be given together",
  })
  .refine((v) => (v.exitLat === undefined) === (v.exitLon === undefined), {
    message: "exitLat and exitLon must be given together",
  })
  .refine((v) => v.nextTripId === undefined || v.exitLat !== undefined, {
    message: "nextTripId needs exitLat and exitLon: the station where the user changes",
  });

function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Index of the stop nearest to the point, if one is close enough. A ring
 * line stops there several times in one run: then the first time after the
 * stop `after`, else the last time before it.
 */
function nearestStopIndex(stopovers: Stopover[], point: { lat: number; lon: number }, after: number): number | undefined {
  let best: number | undefined;
  let bestKm = MAX_BOARDING_DISTANCE_KM;
  stopovers.forEach((stop, i) => {
    const km = distanceKm(stop, point);
    if (km <= bestKm) {
      best = i;
      bestKm = km;
    }
  });
  if (best === undefined) return undefined;
  const passes = stopovers.map((s, i) => (sameStop(s, stopovers[best!]) ? i : -1)).filter((i) => i >= 0);
  return passes.find((i) => i > after) ?? passes[passes.length - 1];
}

async function lookUpNotices(
  notices: NoticeSource | undefined,
  status: TrainStatus,
  boarding: number | undefined,
): Promise<TrainNotices> {
  if (!notices) return { status: "off" };
  if (!DB_MODES.has(status.mode)) return { status: "not-covered" };
  if (boarding === undefined) {
    return { status: "error", message: "No boarding stop given (pass boardLat/boardLon)" };
  }
  const stop = status.stopovers[boarding];
  if (!status.trainNumber) return { status: "error", station: stop.stationName, message: "Train number unknown" };
  try {
    const scheduled = stop.scheduledDeparture ?? stop.scheduledArrival;
    if (!scheduled) return { status: "error", station: stop.stationName, message: "No timetable time at this stop" };
    const found = await notices.getNoticesForTrain(
      stop,
      status.trainNumber,
      scheduled,
      stop.predictedDeparture ?? stop.predictedArrival,
    );
    if (!found) return { status: "station-not-found", station: stop.stationName };
    return { status: "ok", station: found.station, notices: found.notices };
  } catch (err) {
    if (err instanceof ProviderError) return { status: "error", station: stop.stationName, message: err.message };
    throw err;
  }
}

export function makeGetTrainStatusTool(
  client: TrainSource,
  notices?: NoticeSource,
  punctuality?: PunctualityStore,
) {
  const estimates = new EstimateMemory();
  return {
    spec: {
      name: "get_train_status",
      description:
        "Full per-stop status for one train run: scheduled and predicted times, arrival and departure delay in minutes at every stop, platform changes, cancellations and service alerts. Takes a tripId from find_train, get_departures or plan_journey. If you know where the user boards, pass that station's coordinates as boardLat/boardLon so their stop is marked. If routeChanges.changed is true, open your answer with it: boardingStopCancelled means the train does not stop where the user boards, endsEarlyAt means it stops short of its planned end; then offer alternatives with plan_journey. timeLoss: 'losing-time' means the train takes clearly longer than planned on this stretch, or its expected time slipped since you last called this tool for it (slipped): open your answer with those facts, say that about 1 in 5 such trains lose 3+ more minutes within 10 minutes, and offer to check again with the same tripId about 5 minutes later. Don't call the train stuck: many such trains are moving again already. change: pass the next train's tripId as nextTripId, with exitLat/exitLon for the station where the user changes, to answer whether they will make their connection: minutesNow is the gap as it looks now, chancePercent the chance to make it given how such delays usually develop; if it is low, look for the next way on with plan_journey from that station. sourcesDisagree: two sources give different delays at the user's stop; give both figures and the range, and state neither as fact. odds says how likely the train is on time (less than 6 minutes late, DB's rule) at the stop where the user gets off (exitLat/exitLon), else where they board: 'running' is what became of past trains this late this long before a stop, 'usual' is this train's record over the past months, 'line-now' (trams, U-Bahn) is only how the line runs right now and not a probability. Give it as a rough chance with what it is based on, never as a promise. lineAhead checks the train against other trains ahead of it on its route: status 'held-up' means a train ahead will hold it up, with an estimate beyond the official prediction. Also returns a text diagram of the route and a link to a live map of this train. Always put this diagram in your reply, unchanged, in a code block, even in a short answer: it is part of the answer, not debug output. boardingNotices holds DB's notices at the boarding stop (delay reasons, missing catering, missing coaches, bike spaces, disruptions); status 'off' means the optional DB API key is not configured. culprit looks for the train holding this one up when it is 10+ minutes late: candidates are suspects with evidence and a confidence, never certain, so say 'may be' and give the evidence; queuedBehind are trains stuck behind it and not the cause; otherFaults may run the other way; notices are DB's disruption texts along the stretch (DB key). If status is 'none-found', say the train holding it up could not be identified. countries.abroad lists the stops ahead that are outside Germany, by country: German sources (DB, the German feed) don't carry disruption notices there, so tell the user that part isn't covered and, if you can search the web, check that country's rail operator for disruptions. Answer the user's question first, then ask whether they want the live view; give the link only if they say yes.",
      inputSchema: {
        type: "object" as const,
        properties: {
          tripId: { type: "string" as const, description: "Trip id from find_train, get_departures or plan_journey" },
          boardLat: { type: "number" as const, description: "Latitude of the station where the user boards (from resolve_station)" },
          boardLon: { type: "number" as const, description: "Longitude of the station where the user boards" },
          exitLat: { type: "number" as const, description: "Latitude of the station where the user gets off, if known: odds are then for arriving there" },
          exitLon: { type: "number" as const, description: "Longitude of the station where the user gets off" },
          nextTripId: { type: "string" as const, description: "Trip id of the train the user changes to where they get off, to get the chance of making that change" },
        },
        required: ["tripId"],
        additionalProperties: false,
      },
    },
    schema: Input,
    handler: async ({ tripId, boardLat, boardLon, exitLat, exitLon, nextTripId }: z.infer<typeof Input>): Promise<SourcedResponse<TrainStatusResult>> => {
      const status = await client.getTrainStatus(tripId);
      const now = Date.now();
      const passed = lastPassedIndex(status.stopovers, now);
      const boarding =
        boardLat !== undefined && boardLon !== undefined
          ? nearestStopIndex(status.stopovers, { lat: boardLat, lon: boardLon }, passed)
          : undefined;
      const exit =
        exitLat !== undefined && exitLon !== undefined
          ? nearestStopIndex(status.stopovers, { lat: exitLat, lon: exitLon }, Math.max(passed, boarding ?? -1))
          : undefined;
      const matters = stopThatMatters(status, exit ?? boarding, now);
      const loss = timeLoss(status, now, estimates);
      const [boardingNotices, { lineAhead, sourcesDisagree }, { countries }, culprit, odds, change] = await Promise.all([
        lookUpNotices(notices, status, boarding),
        lookUpAhead(client, status, boarding, matters, now),
        lookUpCountries(client, status, now),
        lookUpCulprit(client, notices, status, now),
        lookUpOdds(client, punctuality, status, matters, now),
        lookUpChange(client, punctuality, status, exit, nextTripId, now),
      ]);
      // The route line is thousands of points: for the checks, not for the agent.
      const { path: _path, ...answer } = status;
      return {
        data: {
          ...answer,
          routeChanges: routeChanges(status, boarding),
          timeLoss: loss,
          ...(sourcesDisagree && { sourcesDisagree }),
          ...(change && { change }),
          odds, boardingNotices, lineAhead, countries, culprit,
        },
        source: "transitous",
        diagram: renderTrainStrip(status, now, boarding, { timeLoss: loss, sourcesDisagree, change, notices: boardingNotices, lineAhead, countries, culprit, odds }),
        mapUrl: trainMapUrl(status.tripId, boarding),
      };
    },
  };
}
