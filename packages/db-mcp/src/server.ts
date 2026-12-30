import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { ZodError } from "zod";

import { TransitousClient } from "./clients/transitous.js";
import { WeatherClient } from "./clients/weather.js";
import { DbTimetablesClient } from "./clients/db-timetables.js";
import { OpenBoardsClient } from "./clients/open-boards.js";
import { loadDbCredentials } from "./db/credentials.js";
import { createCache } from "./cache.js";
import { makeResolveStationTool } from "./tools/resolve_station.js";
import { makeGetDeparturesTool } from "./tools/get_departures.js";
import { makeFindTrainTool } from "./tools/find_train.js";
import { loadPunctuality, type PunctualityStore } from "./punctuality.js";
import { makeGetTrainStatusTool, type NoticeSource } from "./tools/get_train_status.js";
import { makePlanJourneyTool } from "./tools/plan_journey.js";
import { makeGetLateTrainsTool } from "./tools/get_late_trains.js";
import { makeGetWeatherRiskTool } from "./tools/get_weather_risk.js";
import { asError, asResult } from "./tools/runtime.js";
import type { SourcedResponse } from "./types.js";

/** The train-data methods the tools need. */
export type TrainData = Pick<
  TransitousClient,
  | "searchStations"
  | "getDepartures"
  | "findTrain"
  | "getTrainStatus"
  | "planJourney"
  | "getTrainsInArea"
  | "countryAt"
>;

/** The weather methods the tools need. */
export type WeatherData = Pick<WeatherClient, "getWarningsNear">;

export interface CreateServerOptions {
  /** `notices` is optional: present only when a DB API key is configured. */
  providers?: { trains: TrainData; weather: WeatherData; notices?: NoticeSource; punctuality?: PunctualityStore };
}

export interface ServerHandle {
  server: Server;
  listTools: () => Promise<{ tools: Tool[] }>;
  callTool: (name: string, args: unknown) => Promise<CallToolResult>;
}

// Live delays change by the minute, so cache briefly: long enough to absorb
// repeated calls inside one conversation turn, short enough to stay current.
const TRAIN_CACHE_TTL_MS = 60 * 1000;
// Station names and weather warnings move slowly.
const SLOW_CACHE_TTL_MS = 5 * 60 * 1000;

export function createServer(opts: CreateServerOptions = {}): ServerHandle {
  const { trains, weather, notices, punctuality } = opts.providers ?? buildDefaultProviders();

  const tools = [
    makeResolveStationTool(trains),
    makeGetDeparturesTool(trains),
    makeFindTrainTool(trains),
    makeGetTrainStatusTool(trains, notices, punctuality),
    makePlanJourneyTool(trains, punctuality),
    makeGetLateTrainsTool(trains),
    makeGetWeatherRiskTool(weather),
  ];
  const byName = new Map(tools.map((t) => [t.spec.name, t]));

  const listTools = async () => ({ tools: tools.map((t) => t.spec) });

  const callTool = async (name: string, args: unknown): Promise<CallToolResult> => {
    const tool = byName.get(name);
    if (!tool) return asError(`Unknown tool: ${name}`);
    try {
      const parsed = tool.schema.parse(args ?? {});
      const res = (await tool.handler(parsed as never)) as SourcedResponse<unknown>;
      return asResult(res);
    } catch (err) {
      if (err instanceof ZodError) {
        return asError(`Invalid arguments for ${name}: ${err.message}`);
      }
      return asError(`Tool ${name} failed: ${(err as Error).message}`);
    }
  };

  const server = new Server(
    { name: "db-mcp", version: "0.2.0" },
    {
      capabilities: { tools: {} },
      // Sent to every MCP client on connect, so agents without the skill see it too.
      instructions: SERVER_INSTRUCTIONS,
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, listTools);
  server.setRequestHandler(CallToolRequestSchema, async (req) =>
    callTool(req.params.name, req.params.arguments),
  );

  return { server, listTools, callTool };
}

const SERVER_INSTRUCTIONS = [
  "Live German train data: delays, positions, the trains ahead of the user's train, DB notices, weather warnings.",
  "get_train_status, plan_journey and get_late_trains return a second text block: a metro-style text diagram (● ○ ▼ ▶ and lines) followed by a Live map link (plan_journey has no map).",
  "Always include that diagram in your reply, unchanged, inside a code block so the columns line up, even when your answer is short. Do not redraw, summarise or drop it.",
  "For get_late_trains give the Live map link straight away. For get_train_status answer first, then ask if the user wants a live view, and give the link only if they say yes.",
  "Asked how likely a train is on time, use the odds in get_train_status (or `usual` per leg in plan_journey) and say what they are based on; for another day, find the train with find_train and that day's time.",
  "If get_train_status says a train is losing time, open your answer with that and offer to check again in about 5 minutes. Don't call the train stuck: no source shows that. If the user is on board and says it stands still, believe them.",
  "Asked whether the user will make a connection, call get_train_status for their train with nextTripId (the next train) and exitLat/exitLon (where they change), or read changes in plan_journey; give the chance and what happens if they miss it.",
  "Where a train is flagged 'feeds disagree', two data sources give different delays or positions: say so rather than stating either as fact.",
].join(" ");

function buildDefaultProviders(): NonNullable<CreateServerOptions["providers"]> {
  const client = new TransitousClient();
  const weatherClient = new WeatherClient();
  const live = createCache<object>({ max: 500, ttlMs: TRAIN_CACHE_TTL_MS });
  const slow = createCache<object>({ max: 500, ttlMs: SLOW_CACHE_TTL_MS });

  // Cache by method name + arguments. Failures are not cached.
  const cached = <A extends unknown[], R extends object>(
    cache: typeof live,
    label: string,
    fn: (...args: A) => Promise<R>,
  ) => {
    return (...args: A): Promise<R> =>
      cache.getOrCompute(`${label}:${JSON.stringify(args)}`, () => fn(...args)) as Promise<R>;
  };

  // Optional DB notices: only with a DB API key (see README, "Using the DB API").
  const creds = loadDbCredentials();
  const boards = creds ? new OpenBoardsClient(creds) : undefined;
  const notices: NoticeSource | undefined = boards && creds
    ? {
        getNoticesForTrain: boards.getNoticesForTrain.bind(boards),
        getBoard: boards.getBoard.bind(boards),
        legacy: new DbTimetablesClient({ clientId: creds.clientId, apiKey: creds.apiKey }),
      }
    : undefined;

  return {
    notices,
    punctuality: loadPunctuality(),
    trains: {
      searchStations: cached(slow, "searchStations", client.searchStations.bind(client)),
      getDepartures: cached(live, "getDepartures", client.getDepartures.bind(client)),
      findTrain: cached(live, "findTrain", client.findTrain.bind(client)),
      getTrainStatus: cached(live, "getTrainStatus", client.getTrainStatus.bind(client)),
      planJourney: cached(live, "planJourney", client.planJourney.bind(client)),
      getTrainsInArea: cached(live, "getTrainsInArea", client.getTrainsInArea.bind(client)),
      // Keeps its own answers for the session: stations don't move.
      countryAt: client.countryAt.bind(client),
    },
    weather: {
      getWarningsNear: cached(slow, "getWarningsNear", weatherClient.getWarningsNear.bind(weatherClient)),
    },
  };
}
