import { z } from "zod";
import type { TransitousClient } from "../clients/transitous.js";
import { knownNow, oddsOfChange, type ChangeTrain } from "../connection.js";
import { ProviderError } from "../errors.js";
import { percent, usualOdds } from "../odds.js";
import type { PunctualityStore } from "../punctuality.js";
import { renderJourneys } from "../render.js";
import type { JourneyChange, JourneyLeg, JourneyOption, SourcedResponse } from "../types.js";

// A transfer is risky when the live gap between arriving and leaving is below this.
export const BUFFER_MINUTES = 5;
/** A change at least this likely needs no plan B. */
const SAFE_PERCENT = 90;
/** Each plan B is one more request, so only the first few get one. */
const MAX_FALLBACKS = 4;
/** Between platforms, when the planner gives no walking time. */
const MIN_WALK_MINUTES = 2;

const Input = z.object({
  fromStationId: z.string().min(1),
  toStationId: z.string().min(1),
  time: z.string().optional(),
});

export function makePlanJourneyTool(client: Pick<TransitousClient, "planJourney">, punctuality?: PunctualityStore) {
  return {
    spec: {
      name: "plan_journey",
      description:
        "Plan a journey between two stations (ids from resolve_station). Returns options with live times and delays per leg, including walking legs between platforms. Each option lists riskyTransfers: changes where the predicted arrival leaves less than 5 minutes before the next train's predicted departure. changes lists every change with chancePercent, the chance to make it: from past months, or, once the trains run, from how late they are now. ifMissed is the next way on if it fails. A change under about 70% deserves a warning even when the timetable looks fine: name it, give plan B, and prefer an option with safer changes. No chance is given for trams and buses. The chance assumes the next train does not wait; never promise that it will. Returns a text diagram of the options: always put it in your reply, unchanged, in a code block. Each train leg's `usual` says how often that train arrives on time (less than 6 minutes late) at the end of the leg, from past months: use it to say which option is more reliable, above all for trips later today or on another day.",
      inputSchema: {
        type: "object" as const,
        properties: {
          fromStationId: { type: "string" as const, description: "Origin station id" },
          toStationId: { type: "string" as const, description: "Destination station id" },
          time: { type: "string" as const, description: "Optional ISO 8601 departure time; defaults to now" },
        },
        required: ["fromStationId", "toStationId"],
        additionalProperties: false,
      },
    },
    schema: Input,
    handler: async ({ fromStationId, toStationId, time }: z.infer<typeof Input>): Promise<SourcedResponse<JourneyOption[]>> => {
      const options = await client.planJourney(fromStationId, toStationId, time);
      const now = Date.now();
      const data = options.map((o) => withChanges(withUsualOdds(annotateRiskyTransfers(o), punctuality), punctuality, now));
      await addFallbacks(client, data, toStationId);
      return { data, source: "transitous", diagram: renderJourneys(data) };
    },
  };
}

function withUsualOdds(option: JourneyOption, store: PunctualityStore | undefined): JourneyOption {
  if (!store) return option;
  return {
    ...option,
    legs: option.legs.map((leg) => {
      if (!leg.tripId || !leg.scheduledArrival) return leg;
      const found = store.usual({ name: leg.trainName, number: leg.trainNumber, mode: leg.mode, stationName: leg.to.name, scheduled: leg.scheduledArrival });
      return found ? { ...leg, usual: usualOdds(store, found) } : leg;
    }),
  };
}

function minutesBetween(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 60_000);
}

/** The trains of an option, each with the minutes on foot since the one before. */
function ridesOf(option: JourneyOption): Array<{ ride: JourneyLeg; walk: number }> {
  const out: Array<{ ride: JourneyLeg; walk: number }> = [];
  let walk = 0;
  for (const leg of option.legs) {
    if (leg.tripId === undefined) {
      walk += minutesBetween(leg.predictedDeparture, leg.predictedArrival);
    } else {
      out.push({ ride: leg, walk: Math.max(walk, MIN_WALK_MINUTES) });
      walk = 0;
    }
  }
  return out;
}

function withChanges(option: JourneyOption, store: PunctualityStore | undefined, now: number): JourneyOption {
  const rides = ridesOf(option);
  const changes = rides.slice(1).map(({ ride: next, walk }, i): JourneyChange => {
    const before = rides[i].ride;
    const base = { atStation: before.to.name, minutes: minutesBetween(before.predictedArrival, next.predictedDeparture) };
    if (!store || before.cancelled || next.cancelled) return base;
    const train = (leg: JourneyLeg, stationName: string, scheduled: string, predicted: string): ChangeTrain => ({
      name: leg.trainName, number: leg.trainNumber, mode: leg.mode, stationName, scheduled, now: knownNow(leg.realTime, scheduled, predicted, now),
    });
    const chance = oddsOfChange(
      store,
      train(before, before.to.name, before.scheduledArrival, before.predictedArrival),
      train(next, next.from.name, next.scheduledDeparture, next.predictedDeparture),
      walk,
    );
    return chance === undefined ? base : { ...base, chancePercent: percent(chance) };
  });
  return { ...option, changes };
}

/** For changes that may fail: the next way on from there. Failures only leave it out. */
async function addFallbacks(client: Pick<TransitousClient, "planJourney">, options: JourneyOption[], toStationId: string): Promise<void> {
  const open = options.flatMap((option) => {
    const rides = ridesOf(option).map((r) => r.ride);
    return (option.changes ?? []).map((change, i) => ({ change, next: rides[i + 1], arrival: rides[rides.length - 1].predictedArrival }));
  });
  const unsafe = open.filter(({ change }) => change.chancePercent !== undefined && change.chancePercent < SAFE_PERCENT);
  await Promise.all(
    unsafe.slice(0, MAX_FALLBACKS).map(async ({ change, next, arrival }) => {
      const after = new Date(Date.parse(next.scheduledDeparture) + 60_000).toISOString();
      const found = await client.planJourney(next.from.id, toStationId, after).catch((err) => {
        if (err instanceof ProviderError) return [];
        throw err;
      });
      const ways = found
        .map((o) => o.legs.filter((l) => l.tripId !== undefined))
        .filter((rides) => rides.length > 0 && rides[0].tripId !== next.tripId && !rides.some((l) => l.cancelled))
        .map((rides) => ({ trains: rides.map((l) => l.trainName), arrival: rides[rides.length - 1].predictedArrival }))
        .sort((a, b) => Date.parse(a.arrival) - Date.parse(b.arrival));
      if (ways[0]) change.ifMissed = { ...ways[0], laterMinutes: minutesBetween(arrival, ways[0].arrival) };
    }),
  );
}

function annotateRiskyTransfers(option: JourneyOption): JourneyOption {
  // Walking legs are part of the transfer, so compare consecutive trains.
  const trains = option.legs.filter((leg) => leg.tripId !== undefined);
  const risky: Array<{ atStation: string; reason: string }> = [];
  for (let i = 0; i < trains.length - 1; i++) {
    const arrive = trains[i];
    const depart = trains[i + 1];
    const arriveAt = Date.parse(arrive.predictedArrival);
    const departAt = Date.parse(depart.predictedDeparture);
    if (!Number.isFinite(arriveAt) || !Number.isFinite(departAt)) continue;
    const gapMinutes = (departAt - arriveAt) / 60000;
    if (gapMinutes < BUFFER_MINUTES) {
      risky.push({
        atStation: arrive.to.name,
        reason: `Only ${Math.max(0, Math.round(gapMinutes))} min between predicted arrival of ${arrive.trainName} and departure of ${depart.trainName} (buffer is ${BUFFER_MINUTES} min)`,
      });
    }
  }
  return { ...option, riskyTransfers: risky };
}
