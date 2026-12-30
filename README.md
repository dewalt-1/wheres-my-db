# Where's My DB?

*A Claude skill + MCP server that tells you **how** Deutsche Bahn delays will affect your trip — not just whether your train is late.*

---

## What it does

Knowing a train is "5 min late" isn't useful. Knowing that the 12-minute delay three stops up the line will eat your 9-minute transfer in Berlin — that's useful.

**Where's My DB?** turns *"is my train on time?"* into a real answer. You ask Claude in plain language and it walks the upstream stops, traces the connection chain, and tells you which delays actually affect *your* journey:

> **Likely 15–18 minutes late.**
> - ICE 597 was already 18 min late at Solingen Hbf (three stops upstream) at 15:42.
> - No scheduled padding before your boarding station at 16:02.
> - Your Frankfurt connection (ICE 599) is currently on time — you'd lose ~14 min of a 16-min transfer.
>
> *Caveat: a single 5-min recovery en route can change this. The official board hasn't updated yet.*

![demo](docs/demo.png)

It also draws the picture in plain text, so it shows up in any chat window or terminal:

```
49 of 434 trains late, 4 losing time
  +53 min  RE4 (26422)    Neuss Hauptbahnhof ●━━━━▶━━━━○ MG Hbf /Europaplatz
  +40 min  IC 2203        Düsseldorf Hbf ●━━━━▶━━━━○ Köln Hbf  ⚠ losing time
  +30 min  ICE 628        Köln Messe/Deutz Bf ●━━▶━━━━━━○ Düsseldorf Hbf  ⚠ losing time

RE4 (26422) → Aachen, Hbf  (live)
 ●  Wuppertal Hbf                  14:57  on time
 ●  Düsseldorf Hbf                 15:21  +55 min
 ●  Neuss Hauptbahnhof             15:36  +55 min
 ▼  train is around here
 ○  MG Hbf /Europaplatz            15:50  +53 min
 ○  Aachen, Hbf                    16:37  +53 min
```

---

## How it works

```
┌──────────────────────────────────────────────────────────┐
│  Claude (Code or Desktop)                                │
│  ┌────────────────────────────────────────────────────┐  │
│  │  Skill: db-delay-predictor                         │  │
│  │  Reasoning playbook: which tool, how to combine    │  │
│  │  signals, how to express confidence honestly.      │  │
│  └────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────┘
                          │  MCP (stdio, JSON-RPC)
                          ▼
┌──────────────────────────────────────────────────────────┐
│  MCP server: db-mcp (TypeScript)                         │
│  Typed data access. No reasoning.                        │
│  ┌─────────────────────────────────────────────────┐     │
│  │ Transitous: stations, departures, per-stop      │     │
│  │ delays, journeys, trains in an area (realtime)  │     │
│  └─────────────────────────────────────────────────┘     │
│  ┌─────────────────────────────────────────────────┐     │
│  │ DWD: official weather warnings for a location   │     │
│  └─────────────────────────────────────────────────┘     │
│  + short in-memory cache                                 │
└──────────────────────────────────────────────────────────┘
```

Two artifacts. Clean split:

- **The MCP server** knows nothing about reasoning. It's typed access to live data.
- **The skill** knows nothing about API endpoints. It's a reasoning playbook in markdown.

Both are independently testable. Both ship in this repo.

---

## What's interesting under the hood

- **It looks at the trains ahead of yours.** Trains can't overtake between two stops. If a train ahead of yours is held or slow on a stretch yours still has to pass, the tool works out when it will clear and what that means for your arrival, so you get "Officially 5 min late at Köln Hbf; RE 5 ahead is held near Bonn, so expect about 15–20 min late" instead of just the official figure. It needs no account or key.
- **It knows how likely your train is on time.** From 43 million stops of past DB data: how often this very train is on time at your stop, and, once it is late, how often trains like it caught up. "About 70%, from 83 runs of this train", or "15 min late now: under 10% to be back on time within the hour". For trams and U-Bahn there is no such archive, so there it says how the line is running right now.
- **You are warned when your train is losing time.** You see how long it has been on this stretch and how long the timetable gives. The server also remembers the times from your earlier questions and compares them: "Its arrival at Arnhem slipped from 16:59 to 17:13 in the last 15 min". The live map compares them by itself every minute. The warning doesn't say "stuck", because the data can't show that: we checked it on about 6,000 trains on one morning (30 December 2026), and half of the trains that slipped reached their next stop within 5 minutes. About 1 in 5 lost 3 or more extra minutes within 10 minutes, twice as many as among other late trains.
- **You see both figures when two sources disagree.** Trains that cross a border are often reported by two countries. If the two differ by 10 minutes or more at your stop, you get both and the range: "German +40 min, Dutch +63 min. Expect about 40–65 min late."
- **You get the chance of making each change.** "7 min to change in Mannheim: about 45% you make it. If you miss it: ICE 915, 25 min later." The timetable calls that change fine; the past delays of both trains say otherwise. Once you are on the way, the chance is worked out from how late the trains are now.
- **It looks for the train holding yours up.** When your train is 10+ minutes late, it checks the trains on the same stretch, which of them are really ahead of yours, and whether a fault is reported on one. It gives suspects with the evidence, says so when it can't tell, and doesn't blame trains queuing behind you.
- **Live data for every kind of train.** Train data comes from [Transitous](https://transitous.org), an open, community-run service built on public timetable and realtime feeds. It covers long-distance, regional, S-Bahn, U-Bahn and tram, with the delay at every stop of a run.
- **Late trains in an area.** One tool lists the trains currently running late around a point, with an estimated position, and marks those losing 10+ minutes between two stops.
- **Optional DB notices.** With a free DB API key, answers also show what DB has posted for your train at your stop: delay reasons ("Repair to a signal"), missing catering, missing coaches, bike spaces, construction work. See [Using the DB API](#using-the-db-api-optional).
- **Weather context.** A separate client asks DWD (Deutscher Wetterdienst) for the official warnings covering a station's exact location, so the agent can explain delays and check conditions for a planned trip.
- **The skill is honest about uncertainty.** Delay predictions are rounded to 5-minute buckets ("about 10–15 minutes late") because precision would be theater. It says which signals it used, what could change, and when it only has timetable data.
- **7 atomic MCP tools, no reasoning baked in.** `resolve_station`, `get_departures`, `find_train`, `get_train_status`, `plan_journey`, `get_late_trains`, `get_weather_risk`. The skill composes them.
- **Diagrams as plain text.** A train's route and the late trains in an area come back as a metro-style text diagram, because text is the one format every agent and chat app can display.
- **A live map, as a link.** The same tools return a link to a small web page ([`docs/index.html`](./docs/index.html), served by GitHub Pages) that shows your train on a real map: the route, where the train is now, and your stop with the delay there. Tracks are emphasised, and streets and buildings appear as you zoom in. A second view shows the late trains around a station. It reads the live data in the browser, so there is no server to run, and it works on a phone.
- **Watch mode.** Ask the agent to keep you posted on a train or a connection. The skill tells it when to re-check and to message you only when something changes, using whatever scheduling and messaging your agent already has.
- **A live smoke check.** Unit tests mock the network, so `npm run smoke -w db-mcp` calls every tool against the real services and fails loudly when an upstream API changes.

---

## Quick start

### Claude Desktop: one file, no terminal

1. Download [wheres-my-db.mcpb](https://github.com/dewalt-1/wheres-my-db/releases/latest/download/wheres-my-db.mcpb).
2. Double-click it. Claude Desktop opens and shows what will be installed. Click **Install**.
   - If nothing opens: in Claude Desktop, go to **Settings > Extensions > Advanced settings**, click **Install Extension** and choose the file.
3. The two DB key fields are optional. Leave them empty, or fill them in later ([what the key adds](#using-the-db-api-optional)).
4. Start a new chat and ask: *Is ICE 597 on time today?*

You don't need to install anything else: Claude Desktop brings its own copy of Node.js. For a new version, download the file and install it again.

### All other agents: build it

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
git clone https://github.com/<you>/wheres-my-db.git
cd wheres-my-db
npm install
npm run build
```

### Wire into Claude Code (terminal)

```bash
claude mcp add db-mcp -s user -- node "$PWD/packages/db-mcp/dist/index.js"
ln -s "$PWD/packages/skill-db-delay" ~/.claude/skills/db-delay-predictor
```

Open a `claude` session, run `/mcp` to confirm `db-mcp` is connected with 7 tools, then ask:

```
Is ICE 597 on time today?
```

### Wire into Codex CLI

OpenAI's Codex CLI speaks MCP. Edit `~/.codex/config.toml` (create it if missing) and add:

```toml
[mcp_servers.db-mcp]
command = "node"
args = ["/absolute/path/to/wheres-my-db/packages/db-mcp/dist/index.js"]
```

Restart `codex`. The 7 tools (`resolve_station`, `get_departures`, `find_train`, `get_train_status`, `plan_journey`, `get_late_trains`, `get_weather_risk`) become callable from any session.

Codex doesn't load `SKILL.md` automatically. To get the reasoning playbook, paste the contents of `packages/skill-db-delay/SKILL.md` into your project's `AGENTS.md` or the Codex system-prompt equivalent. (Verify the exact mechanism against current Codex docs — the config schema has shifted across versions.)

### Wire into opencode

[opencode](https://opencode.ai) also speaks MCP. Edit `~/.config/opencode/opencode.json` (global) or a project-local `opencode.json`:

```json
{
  "mcp": {
    "db-mcp": {
      "type": "local",
      "command": ["node", "/absolute/path/to/wheres-my-db/packages/db-mcp/dist/index.js"],
      "enabled": true
    }
  }
}
```

Restart opencode. Same 7 tools become available.

For the reasoning playbook: copy the body of `packages/skill-db-delay/SKILL.md` into your project's `AGENTS.md` (opencode's instruction file) or use it as the system prompt.

### Wire into Hermes Agent

[Hermes Agent](https://github.com/NousResearch/hermes-agent) by Nous Research speaks MCP natively and — unlike Codex and opencode — supports the [agentskills.io](https://agentskills.io) open standard, which is the same format `SKILL.md` uses. The skill auto-loads, no system-prompt copy-paste needed.

Add the MCP to `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  db-mcp:
    command: "node"
    args: ["/absolute/path/to/wheres-my-db/packages/db-mcp/dist/index.js"]
```

Then install the skill by symlinking the same way as for Claude:

```bash
mkdir -p ~/.hermes/skills
ln -s "$PWD/packages/skill-db-delay" ~/.hermes/skills/db-delay-predictor
```

Run `hermes chat` and ask:

```
Is ICE 597 on time today?
```

### Any other MCP client

The server is a stdio MCP — it speaks JSON-RPC over stdin/stdout per the [Model Context Protocol spec](https://modelcontextprotocol.io). Any client that implements MCP can use it. The shape is always roughly the same: a command + args pointing at `packages/db-mcp/dist/index.js`. The skill is Claude-specific in its frontmatter format, but its prose transfers cleanly into any system-prompt or custom-instructions slot.

---

## Where the odds come from

The chances of being on time are worked out from [piebro/deutsche-bahn-data](https://huggingface.co/datasets/piebro/deutsche-bahn-data), an open archive of DB's live data (CC BY 4.0, Deutsche Bahn AG). A table of 3.6 MB ships with the server (`packages/db-mcp/data/`), so working out the odds needs no key and no extra requests.

- **What it covers:** 45,000 trains, September to November 2026: long-distance, regional and S-Bahn, at German stations.
- **How good it is:** built from September and October and tested on November, it was right within a few points for long-distance and regional trains: of the times it said 75% for a long-distance train, 77% were on time. For S-Bahn trains already running late it can be about 10 points too hopeful in the middle of the range.
- **Changes between trains:** the chance of making a change was compared with 34,000 real changes in November 2026. Of the changes it gave 45%, 47% worked; of those at 65%, 70%; of those at 93%, 96%. November is also one of the three months in the table, so expect slightly worse in other months. The chance assumes that the next train does not wait for you.
- **What it can't know:** strikes, storms, building sites, or a new timetable. After the timetable change each December, trains are matched by number and station; a train it doesn't know gets the figures of its line there.
- **Refreshing it:** download newer monthly files from the archive, then run `uv run --with duckdb packages/db-mcp/scripts/build-punctuality.py <folder>`.

---

## Using the DB API (optional)

Everything above works without any account. If you add a free key for Deutsche Bahn's own API (OpenBoards), answers about your train also show what DB has posted about it: delay reasons, missing coaches, catering, and disruptions in plain words. A real example from ICE 124 at Köln:

```
DB notices at Köln Hbf:
 • Repair work on a set of switches between Cologne Central Station and Düsseldorf Central Station is disrupting rail service. …
```

The key also helps when your train is held up: the search for the train causing it can then use DB's recorded times and its fault notices. Without a key you simply don't get these; nothing else changes.

### 1. Get a free key

1. Register at the [DB API Marketplace](https://developers.deutschebahn.com/db-api-marketplace/apis/start). It uses a DB customer account (the same as a bahn.de login) and confirms your email with a code.
2. Create an application ("Neue Anwendung erstellen"). Only the title is required; leave the certificate and redirect URL empty.
   - If saving fails with an error about `application_public_certificate_entry`, paste a throwaway certificate into the certificate field. It is never used for this API. To make one: `openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 730 -subj "/CN=wheres-my-db"`, then paste the contents of `cert.pem`.
3. Copy the **Client ID** and the **Client Secret**. The secret is shown only once.
4. Open [OpenBoards](https://developers.deutschebahn.com/db-api-marketplace/apis/product/open-boards), choose the **Free** plan, click **Abonnieren** (subscribe) and select your application.

Have a key from before November 2026? Subscribe the same application to OpenBoards; the key stays the same.

### 2. Add the key

**Option A: the setup command (recommended).** In a terminal, in this repository:

```bash
npm run setup-db-api
```

It asks for the Client ID and the Client Secret (hidden as you type), checks them with DB, and saves them to `~/.config/wheres-my-db/db-api.json`, readable only by you. This works for every agent, because the server reads that file itself. Restart your agent afterwards.

**Option B: environment variables in your agent's config.** The server also reads `DB_CLIENT_ID` and `DB_API_KEY`. For Claude Code:

```bash
claude mcp add db-mcp -s user -e DB_CLIENT_ID=your-client-id -e DB_API_KEY=your-client-secret -- node "$PWD/packages/db-mcp/dist/index.js"
```

In Claude Desktop, open **Settings > Extensions > Where's My DB?** and fill in the two key fields. The Client Secret goes into "DB API Key".

Codex, opencode and Hermes have an equivalent environment setting in their MCP config.

Environment variables win over the saved file. While developing, a `.env` file at the repository root with the same two names also works; git ignores it.

**Why a terminal command and not something you tell the agent?** Typing the key into a chat would send it through the AI conversation and its logs. The setup command keeps it on your machine.

### 3. Check or remove it

```bash
npm run db-api-status
```

This says where the key was found and whether DB accepts it, without printing it. To delete the saved key: `node packages/db-mcp/dist/index.js remove-db-api`.

### Good to know

- **Limits:** the free plan allows 10 calls a second. Boards are cached for one minute.
- **Scope:** German stations only. For stops abroad, the answer says which part of the route is not covered.
- **Each user needs their own key.** Keys are personal; don't put yours in the repository or share it.
- **The older Timetables API:** DB takes no new subscriptions and plans to switch it off in mid-2027. If your key still has it, it is used for one thing: DB's latest reason for your train at its next stop, including stops abroad.
- **Licence:** Timetables data is published under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). For OpenBoards, DB links to the [terms of its departure-board website](https://db.info/nutzungsbedingungen-web-bahnhofstafel). Credit: Deutsche Bahn AG.

---

## Repo layout

```
packages/
├── db-mcp/                  TypeScript MCP server
│   ├── src/
│   │   ├── server.ts        wiring + cache integration
│   │   ├── tools/           one file per MCP tool
│   │   ├── clients/         Transitous (trains), DWD (weather), DB Timetables (notices)
│   │   ├── db/              DB message codes and key handling
│   │   ├── setup-db-api.ts  terminal commands to save, check and remove the DB key
│   │   ├── line-ahead.ts    checks your train against the trains ahead of it
│   │   ├── time-loss.ts     is the train losing time right now?
│   │   ├── second-source.ts compares two sources' figures for one train
│   │   ├── culprit.ts       looks for the train holding yours up
│   │   ├── route-changes.ts cancelled stops, early ends, late starts
│   │   ├── punctuality.ts   reads the table of past punctuality
│   │   ├── odds.ts          how likely the train is on time at a stop
│   │   ├── connection.ts    how likely you make a change between two trains
│   │   ├── render.ts        plain-text route and late-train diagrams
│   │   ├── map-link.ts      links to the live map page
│   │   ├── cache.ts         LRU
│   │   └── types.ts         normalized domain types
│   ├── scripts/smoke.mjs    live check against the real services
│   ├── scripts/line-ahead-sweep.mjs  live check of the line-ahead estimate
│   └── tests/               vitest + msw
└── skill-db-delay/
    └── SKILL.md             the reasoning playbook
docs/index.html              the live map page (GitHub Pages)
```

---

## Test it

```bash
npm test
```

Tests cover the cache, the data clients, key handling, the tools, and server wiring. Network calls are mocked via [msw](https://mswjs.io), using trimmed real responses as fixtures; failure modes (timeout, 5xx, malformed bodies) are part of the test surface.

GitHub runs these tests for every pull request, and once a day it calls every tool against the real services.

To check yourself that the real services are still reachable and shaped as expected:

```bash
npm run smoke -w db-mcp
```

To build the file for Claude Desktop (`dist/wheres-my-db.mcpb`):

```bash
npm run bundle
```

The script starts the finished copy once and asks it for its tools, so a file that doesn't start is never built.

To see the line-ahead estimate on live data (it finds trains that are held right now and checks the trains following them):

```bash
npm run sweep -w db-mcp
```

---

## Credits

- [Transitous](https://transitous.org) — the open, community-run transit API (built on [MOTIS](https://github.com/motis-project/motis)) that provides all train data. Please use it considerately.
- [OpenFreeMap](https://openfreemap.org) and [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors — the basemap of the live map, drawn with [MapLibre](https://maplibre.org).
- [Deutsche Bahn AG](https://developers.deutschebahn.com) — the optional notices come from DB's Timetables API (CC BY 4.0). The message code list follows DB's own and was cross-checked against [Travel-Status-DE-IRIS](https://github.com/derf/Travel-Status-DE-IRIS) by Birte Kristina Friesel.
- [DWD (Deutscher Wetterdienst)](https://www.dwd.de) — Germany's official weather service, source of the weather warnings.

## License

MIT
