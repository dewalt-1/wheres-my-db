import { z } from "zod";
import type { TransitousClient } from "../clients/transitous.js";
import { ProviderError } from "../errors.js";
import { areaMapUrl } from "../map-link.js";
import { renderLateTrains } from "../render.js";
import type { SourcedResponse, TrainInArea } from "../types.js";

const KM_PER_DEGREE_LAT = 111;

const Input = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  radiusKm: z.number().min(1).max(150).optional(),
  minDelayMinutes: z.number().min(0).optional(),
});

/** Enough to answer with; a big area has hundreds, which overflowed agents. */
const MAX_LISTED = 20;

type LateTrain = Pick<
  TrainInArea,
  "tripId" | "trainName" | "mode" | "fromStation" | "toStation" | "delayMinutes" | "delayGainedOnSegmentMinutes" | "losingTime" | "feedsDisagree" | "realTime"
>;

interface LateTrainsData {
  trainsChecked: number;
  lateCount: number;
  losingTimeCount: number;
  /** Late trains per kind, e.g. { SUBURBAN: 20, TRAM: 10 }. */
  lateByMode: Record<string, number>;
  /** Kinds not counted, because the area has too many vehicles for one answer. */
  leftOut?: string[];
  /** The worst ones only; the counts above cover all of them. */
  lateTrains: LateTrain[];
}

function listed(t: TrainInArea): LateTrain {
  const { tripId, trainName, mode, fromStation, toStation, delayMinutes, delayGainedOnSegmentMinutes, losingTime, feedsDisagree, realTime } = t;
  return { tripId, trainName, mode, fromStation, toStation, delayMinutes, delayGainedOnSegmentMinutes, losingTime, feedsDisagree, realTime };
}

export function makeGetLateTrainsTool(client: Pick<TransitousClient, "getTrainsInArea">) {
  return {
    spec: {
      name: "get_late_trains",
      description:
        "Trains currently running late around a point (station coordinates from resolve_station). lateCount, losingTimeCount and lateByMode count all of them; lateTrains lists the worst 20. Each has the two stops it is between, its predicted delay at its next stop, and losingTime=true when it is losing 10+ minutes between two stops (it may be held or already moving again; for a check on one train call get_train_status twice, about 5 minutes apart). feedsDisagree=true means two data sources report this run with clearly different delays or positions; say so rather than picking one. Also returns a text diagram and a link to a live map of the area. Always put this diagram in your reply, unchanged, in a code block, even in a short answer: it is part of the answer, not debug output. Give the map link straight away. Default radius 40 km, default minimum delay 5 min. leftOut lists the kinds that are not counted, in an area with too many vehicles: say so, and offer a smaller radius.",
      inputSchema: {
        type: "object" as const,
        properties: {
          lat: { type: "number" as const, description: "Latitude of the centre point" },
          lon: { type: "number" as const, description: "Longitude of the centre point" },
          radiusKm: { type: "number" as const, description: "Search radius in km (default 40, max 150)" },
          minDelayMinutes: { type: "number" as const, description: "Only return trains at least this late (default 5)" },
        },
        required: ["lat", "lon"],
        additionalProperties: false,
      },
    },
    schema: Input,
    handler: async ({ lat, lon, radiusKm, minDelayMinutes }: z.infer<typeof Input>): Promise<SourcedResponse<LateTrainsData>> => {
      const radius = radiusKm ?? 40;
      const minDelay = minDelayMinutes ?? 5;
      const dLat = radius / KM_PER_DEGREE_LAT;
      const dLon = radius / (KM_PER_DEGREE_LAT * Math.cos((lat * Math.PI) / 180));
      const box = { minLat: lat - dLat, minLon: lon - dLon, maxLat: lat + dLat, maxLon: lon + dLon };
      let leftOut: string[] | undefined;
      const trains = await client.getTrainsInArea(box).catch((err) => {
        if (!(err instanceof ProviderError && err.kind === "too_many")) throw err;
        leftOut = ["TRAM", "SUBWAY"];
        return client.getTrainsInArea(box, true);
      });
      const lateTrains = trains
        .filter((t) => t.delayMinutes >= minDelay)
        .sort((a, b) => b.delayMinutes - a.delayMinutes);
      const lateByMode: Record<string, number> = {};
      for (const t of lateTrains) lateByMode[t.mode] = (lateByMode[t.mode] ?? 0) + 1;
      return {
        data: {
          trainsChecked: trains.length,
          lateCount: lateTrains.length,
          losingTimeCount: lateTrains.filter((t) => t.losingTime).length,
          lateByMode,
          ...(leftOut && { leftOut }),
          lateTrains: lateTrains.slice(0, MAX_LISTED).map(listed),
        },
        source: "transitous",
        diagram: renderLateTrains(lateTrains, { trainsChecked: trains.length, leftOut }),
        mapUrl: areaMapUrl(lat, lon, radius, minDelay),
      };
    },
  };
}
