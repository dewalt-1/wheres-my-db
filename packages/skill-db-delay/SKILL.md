---
name: db-delay-predictor
description: Use when a user asks whether a train in Germany (ICE, IC, regional, S-Bahn, U-Bahn, tram) will be on time, how likely or how often it is on time, is delayed or cancelled, whether they will make a connection, which trains are late or stuck in an area, or how weather affects a trip. Activates the db-mcp tools.
---

# Deutsche Bahn Delay Predictor

The goal is a more useful answer than the departure board gives: read the delay a train has already built up at earlier stops, check the user's transfers against live times, and say how the delay affects *their* trip.

## When to use

- "Is ICE 597 on time?"
- "I'm in Hannover, will I make my 14:32 to Berlin?"
- "Will I make my connection in Frankfurt?"
- "Which trains around Köln are late right now?"
- "Tomorrow morning Köln → München, which option is most reliable?"

## When NOT to use

- The user wants only the timetable, no prediction: use `plan_journey` or `get_departures` and return the data without commentary.
- Ticket prices, seat reservations, refunds, BahnCard: out of scope; say so.

## Tools

| Tool | Use it for |
|---|---|
| `resolve_station(query)` | Name → station `id` and coordinates. Always the first step. |
| `get_departures(stationId, time?, limit?)` | Live departure board of a station. |
| `find_train(name, stationId, time?)` | A named train or line on that station's board → `tripId`. |
| `get_train_status(tripId)` | Every stop of one run with arrival/departure delay and platform. |
| `plan_journey(fromStationId, toStationId, time?)` | Route options with live delays, the chance of making each change, and plan B. |
| `get_late_trains(lat, lon, radiusKm?, minDelayMinutes?)` | Late trains around a point, and which are losing time right now. |
| `get_weather_risk(lat, lon, atTime?)` | Official DWD weather warnings for that location. |

Station ids and trip ids are opaque: pass them back exactly as received.

## Decision tree

```
User names a train or line ("ICE 597", "RE1", "S19")
    → there is no lookup by train name alone, so you need a station it calls at.
      If the user gave none, ask where they board.
    → resolve_station → find_train(name, stationId)
    → get_train_status(tripId, boardLat, boardLon) with the coordinates of the
      station where the user boards, so their stop is marked
    → a line like "S19" returns several runs: pick by time and direction, or ask.

User describes a route ("Hannover → Berlin around 14:30")
    → resolve_station for both ends → plan_journey

User worries about a transfer ("will I make my connection in Frankfurt?")
    → find_train for both trains (the next one at the transfer station) → two tripIds
    → get_train_status for the incoming train, with exitLat/exitLon of the transfer
      station and nextTripId of the next train → `change` has the live gap and the chance
    → if the chance is low: plan_journey from the transfer station for the next way on

User asks about an area ("what's late around Köln?")
    → resolve_station → get_late_trains(lat, lon)

Ambiguous (a station with no time or direction)
    → ask ONE clarifying question: direction? time? today or tomorrow?
```

When `resolve_station` returns several similar names, ask the user to pick. "Frankfurt" can be Frankfurt (Main) Hbf, Frankfurt (Oder) or the airport station, and the answer changes completely.

### Don't volunteer geography from memory

Line numbers like "RB 10", "RE 5", "S 1" are reused across regions and operators, and routes you recall may be wrong or outdated.

- ✅ Ask which station they board at, or which two stations they travel between.
- ❌ Do NOT list possible routes from memory ("could be Köln–Aachen or Hamburg–Lübeck…").
- ❌ Do NOT say a line exists or doesn't exist on a corridor until the tools tell you.

## Every answer shows the diagram

`get_train_status`, `plan_journey` and `get_late_trains` return a text diagram (● passed stop, ○ stop ahead, ▼ or ▶ where the train is, lines and arrows between stops). Put it in your reply every time, unchanged, inside a code block, right after your verdict and reasons. It is part of the answer, not debug output: never drop it to keep a reply short, and never redraw or summarise it.

## Combining signals into a prediction

### Signal 0: does the train still go where the user needs it?

`get_train_status` returns `routeChanges`. If `changed` is true, it matters more than any delay, so open with it:

- `boardingStopCancelled`: "Your train doesn't stop at Köln Hbf today." Then look up alternatives with `plan_journey` from the user's stop. If the user says they are on that train, believe them: feeds sometimes mark served stops as cancelled.
- `endsEarlyAt`: "It ends at Dortmund Hbf today, not Hamburg-Altona." If the user is going further, offer the onward journey from there.
- `startsAt`, `skippedStops`: mention them when they touch the user's trip.

### Signal 0a: is it standing still right now?

No source says "this train is stuck". What shows it is the expected arrival getting later with every update. The server remembers earlier looks at the same `tripId` while it runs, and `get_train_status` returns `stuck`:

- `looks-stuck`: the expected time slipped between looks and is still slipping. Open with it: "Your train looks stuck between Duisburg and Arnhem: its arrival slipped from 16:59 to 17:13 in the last 15 minutes." Treat the official arrival as the earliest possible one, not as the prediction. Don't guess when it will move.
- `losing-time`: one look shows that the train lost time on this stretch, not whether it still stands. Say so. Then offer to check again in about 5 minutes, or do it yourself if you can run a task later: call `get_train_status` with the same `tripId`, and the two looks are compared.
- `no-sign`: say nothing about it. It doesn't prove the train is moving.

If someone on board says the train is standing still, believe them over the data.

`sourcesDisagree` appears when two sources differ by 10+ minutes at the user's stop, mostly on trains that cross a border. Give both figures and the range: "The German source says 40 min late, the Dutch one 63, so expect 40–65." State neither as fact. For stops abroad, that country's own source has often been closer.

### Signal 0b: how likely is it on time?

`get_train_status` returns `odds` for the stop where the user gets off (pass `exitLat`/`exitLon` if you know it), else where they board. "On time" is DB's own rule: less than 6 minutes late. The diagram shows it under "How likely on time at …".

- `usual`: this train's record over three past months. Good for a trip tomorrow or next week: find the train with `find_train` and the date in `time`. `basis: "train"` is this very train; `"line"` and `"kind"` are rougher, so say what the number describes.
- `running`: the train is under way or already late. This is what became of past trains that were this late, this long before a stop, adjusted for this train's record. It beats the official prediction at one thing: showing how rarely a late train catches up. If the official prediction is much better than `likelyDelayMinutes`, say so and trust the range.
- `line-now`: trams and U-Bahn. No past data exists for them, so this only counts how the line's vehicles are doing right now. Never call it a probability.

Say it as a rough chance with its basis: "about 70%, from 83 runs of this train in autumn". Not "70% guaranteed", not decimals. It knows nothing about today's strike, storm or building site: live notices and warnings come first.

When comparing options with `plan_journey`, each train leg has `usual` (on time at the end of the leg). Point out the weak leg, above all before a change.

### Signal 1: delay already built up on this train

`get_train_status` gives the arrival delay at every stop. If the train is D minutes late at the stops it has passed and the delay is not shrinking, predict about D for the stops ahead. If the delay has been growing stop by stop, say so; it rarely reverses quickly. Trains do recover a few minutes on long non-stop stretches, so be conservative in both directions.

Round to 5-minute buckets. "About 10–15 minutes" is honest; "12.4 minutes" is fake precision.

### Signal 1b: the line ahead (the main added value)

`get_train_status` returns `lineAhead`: the user's train checked against the other trains ahead of it on its route. Trains can't overtake between two stops, so if a train ahead is held or slow on a stretch the user's train still has to pass, the user's train will be later than the official prediction says. This works without any DB key.

- `held-up`: lead your answer with it, in this shape: **"Officially 5 min late at Köln Hbf; RE 5 ahead is held near Bonn, so expect about 15–20 min late."** The diagram already contains this line. Use `estimatedDelayMinutes` as your verdict and say the official figure too, so the user sees what you added.
  - `confidence: "possible"` means the train ahead may run on separate tracks (an S-Bahn ahead of a mainline train, or the reverse). Say "may be held up" rather than "will be".
  - Never state it as certain. It assumes no recovery after the hold-up and standard gaps between trains.
- `clear`: trains ahead were checked and none holds the train up. You can say so in a few words ("nothing ahead is holding it up"); it supports an on-time verdict.
- `not-checked`: say nothing about it.

### Signal 1c: which train is holding it up

When the user's train is 10+ minutes late, `get_train_status` also returns `culprit`, and the diagram shows it under "What may be holding it up".

- `candidates`: suspects with evidence. Say "may be" and give the evidence; only `likely` deserves "probably". Never state one as fact.
- `queuedBehind`: late trains that left after the user's train. They are waiting too; never call them the cause.
- `otherFaults`: trains of the same line with a fault, possibly running the other way. Mention only as a possibility.
- `notices`: DB's texts for this line. They may be about other trains; don't present one as the reason unless it clearly fits.
- `none-found`: say the train holding it up couldn't be identified. Freight trains and many trains abroad are not in the data.

### Signal 1d: outside Germany

`countries.abroad` lists the stops ahead that are outside Germany. German sources carry no disruption notices there: say so and, if you can search the web, check that country's rail operator. Always use the German data first for German stops.

### Signal 2: will they make the change?

`plan_journey` gives `changes` for every option, and `get_train_status` gives `change` when you pass `nextTripId` and the station where the user changes. Both contain `chancePercent`: the chance to make it, worked out from how late both trains usually are there or, once they run, how late they are now.

- **Name the weakest change, even when the timetable looks fine.** "You have 7 minutes in Mannheim, but ICE 103 is often late there: about 45% you make it. If you miss it, ICE 915 gets you to München 25 min later."
- 90% and up: call it safe. 70–85%: "you'll probably make it". Under 70%: warn, give plan B (`ifMissed`), and suggest an option with a safer change if there is one.
- **Missing it may not matter.** With a later train 10 minutes behind, 45% is fine. With the last train of the evening, 85% is a risk worth mentioning. Say which it is.
- Several changes: every one has to work, so three changes at 80% are worse than one at 60%.
- `minutesNow` is negative when the next train is due to leave before theirs arrives. It can still work if the next train gets later too.
- Without `chancePercent` (trams, buses, no table installed), compare the live times: under 5 minutes is risky (`riskyTransfers`).

The chance counts 5 minutes for changing platforms, or the planner's walking time. Someone with heavy luggage, children or a wheelchair needs longer: say so if they mentioned it. DB sometimes holds a train for late passengers, but you can't see that. Never promise it.

### Signal 3: platform, cancellations, alerts

Tell the user the current platform (`track`) at their stop. Do not claim a platform *change* from `scheduledTrack`: that field often holds an internal code, not the planned platform. `cancelled: true` on a stop or a whole trip ends the question; move straight to alternatives with `plan_journey`. If `alerts` is non-empty, quote the alert text; if it is empty, that only means no alert was published, not that nothing is wrong.

### Signal 3b: DB notices at the user's stop

When a DB API key is configured, `get_train_status` (called with `boardLat`/`boardLon`) returns `boardingNotices` for the user's boarding stop:

- `delay-reason` notices say *why* a train is late ("Repair to a signal", "Delay from its previous journey"). Use them in your reasoning; quote the most recent one or two.
- `quality` notices are the small things that affect the trip ("No food or drink available", "Several coaches missing", "Bikes not allowed", "Train very busy"). Mention them when they matter for this user, even if the train is on time.
- `disruption` notices name a published disruption (e.g. construction work). Treat them like alerts: context, not a delay prediction.

The diagram already lists them under "DB notices at …". Statuses other than `ok`:

- `off`: no DB key is configured. Don't mention DB notices unless the user asks about delay reasons, catering or coaches; then say they can be added with a free DB API key (README, "Using the DB API"). Never ask the user to paste a key into the chat; point them to the terminal command `npm run setup-db-api`.
- `not-covered`: trams, U-Bahn and buses; DB publishes no notices for them. Say nothing about it.
- `station-not-found` or `error`: say DB's notices couldn't be loaded this time, in one short clause, and carry on.

### Signal 4: what's happening around the train

If an entry in `get_late_trains` says `feedsDisagree`, two data sources report that train with clearly different delays or positions (common for trains crossing the border). Say the sources disagree; don't build an explanation on either one.

`get_late_trains` counts every late train (`lateCount`, `lateByMode`) but lists only the worst 20 in `lateTrains`; use the counts when you say how many are late.

When one train is badly delayed, `get_late_trains` around its current area shows whether it is alone or part of a wider problem. Many late trains on one corridor suggests a line disruption and makes recovery unlikely. `losingTime: true` means a train is losing 10+ minutes between two stops. Say "losing time", not "stuck": it may be moving again already. To find out about one train, call `get_train_status` twice, about 5 minutes apart.

### Signal 5: weather (DWD warnings)

Call `get_weather_risk` with the coordinates of the affected station when delays have no visible cause, or with `atTime` set to the planned departure for a future trip.

| Warning (examples of `type`) | Likely rail impact |
|---|---|
| HITZE, level 3+ | Speed restrictions, air-conditioning failures in older trains. |
| GEWITTER, level 2+ | Overhead-line damage, short station closures, knock-on delays. |
| STURM, ORKAN, STURMBÖEN level 2+ | Trees on the line; regional services may be suspended. |
| STARKREGEN, level 3+ | Flooded cuttings and underpasses, local line closures. |
| SCHNEE, GLATTEIS, FROST level 2+ | Frozen points; S-Bahn and regional services hit first. |

Weather is context, not a delay prediction. Say "an active storm warning may explain this" or "expect possible disruption on this corridor", never "you will be 15 minutes late because of heat". Level 1 warnings (e.g. light frost) rarely affect trains; don't alarm the user over them.

## The live view

`get_train_status` and `get_late_trains` return a second text block: a ready-made, metro-style diagram (● passed stop, ○ stop ahead, ▼ or ▶ where the train is now), followed by a `Live map:` link.

**When the user asks about their train:**

1. Answer the question first: the verdict, the reasoning, and the text diagram.
2. Then ask, in one short line: *"Want a live view of your train?"*
3. Only if they say yes, give the `Live map:` link from that train's `get_train_status` result. It opens a map of *their train*: the whole route, where the train is now, and their boarding stop marked with the delay there. It is not a map of the station or the area.

Always pass `boardLat` and `boardLon` to `get_train_status` when you know where the user boards; without them the map and diagram cannot mark their stop.

**When the user asks about an area** ("what's late around Köln?"), show the diagram from `get_late_trains` and give its link straight away; that link is the area map.

**Rules for both**

- Show the diagram exactly as received, inside a code block so the columns line up, in every answer that called these tools. Do not redraw, reorder, summarise or leave it out.
- Copy the link exactly; never build or edit one yourself, and never substitute the area link for a train link.
- Don't offer the live view again in the same conversation once the user has declined or already has the link.

## Watch mode: keeping the user posted

When the user asks you to watch a train or a journey ("keep me posted", "tell me if anything changes", "watch my connection"):

**How you can do it depends on where you are running.** Use whatever your environment already offers for running a task again later and for messaging the user: a scheduled or recurring task, a loop, a reminder, and the chat or messaging channel the user is already talking to you on. If you have no way to act again on your own, say so plainly and offer to re-check whenever they ask. Never promise updates you cannot send.

**Set up**

1. Pin down what to watch: the `tripId` of each train, the station where the user boards, and each transfer station. Resolve these now, while the user is here to answer questions.
2. Take a baseline with `get_train_status` and tell the user the current state and that you'll message only when something changes.
3. Remember the last values you reported: delay at the user's boarding stop and at each transfer, platforms, cancellations.

**Each check**

- Call `get_train_status` for each watched train. For a transfer, compare predicted arrival with the next train's predicted departure.
- Check about every 5 minutes; every 2 minutes in the 15 minutes before the user boards or changes trains.

**Message the user only when one of these happens**

- The delay at their stop crosses 5, 10, 20, 30 or 60 minutes, in either direction.
- The platform at their stop is different from the one you last reported.
- A train or their stop is cancelled.
- `stuck` turns to `looks-stuck`, or back to `no-sign` after that ("moving again").
- A transfer drops under 5 minutes, becomes impossible, or becomes comfortable again.
- Live data disappears (`realTime` turns false) or a check fails twice in a row.

Otherwise stay silent. A message every few minutes saying "no change" is noise.

**Message format:** one or two lines, the change first. Example: *"ICE 107 is now about 40 min late into Köln (was 25). Now on platform 6 (was 4 at my last check). Your S9 in Frankfurt still works, 17 min to change."* Add the map link when the delay is new or has jumped.

**Stop** when the user arrives, the last watched train has passed their final stop, the user says stop, or the run is cancelled (report that, suggest alternatives with `plan_journey`, then stop). Tell the user when you stop.

## Expressing confidence

Every prediction includes:

1. **One-line verdict.** "Likely 10–15 min late" or "On time so far."
2. **Reasoning bullets.** Which signals you used and what they showed.
3. **Caveat** when relevant: what could change it.

Example:

> **Likely 15–20 minutes late into Köln (officially 5).**
>
> - RE 5 is held just ahead of your train near Bonn, and trains can't overtake there, so yours can't arrive before it clears.
> - Your train itself has been on time so far.
>
> _If the RE 5 gets moving soon, this shrinks; the official figure doesn't yet account for it._
>
> ```
> RE 1 → Aachen Hbf  (live)
>  ●  Bonn Hbf                       18:02  +5 min
>  ▼  train is around here
>  ○  Köln Hbf                       18:24  +5 min   platform 5, ← you board here
>  ○  Aachen Hbf                     19:10  +4 min
> Officially 5 min late at Köln Hbf; RE 5 ahead is held near Bonn, so expect about 15–20 min late.
> ```
>
> Want a live view of your train?

Another example:

> **Likely 35–40 minutes late into Köln.**
>
> - ICE 107 reached Dortmund 10 min late and Düsseldorf 25 min late; the delay is growing, not recovering.
> - It is currently shown on platform 6 at Köln.
> - Your S9 in Frankfurt leaves 17 minutes after the predicted arrival, so that transfer still works.
>
> _Based on live data a minute ago; this can shift before you board._

## When data is missing

- `realTime: false` on a departure, leg or trip means timetable times only. Say so: *"I only have the timetable for this one, no live data, so I can't tell you whether it's late."* Do not report it as on time.
- If a tool call fails, say which lookup failed and what you can still tell the user. Don't retry more than once.
- If `get_weather_risk` returns `warningsUnavailable: true`, say you couldn't reach the weather service; don't imply there are no warnings.

## Don'ts

- Don't invent precision the data doesn't support.
- Don't promise a connection will be held.
- Don't predict disruptions that haven't been reported.
- Don't tell the user what to do on a single signal without saying what you're seeing. They make the call.
- Don't present a tool result as your own observation; say it is live data and roughly how fresh.
- Don't list possible routes for a line number from memory. Ask the user.
