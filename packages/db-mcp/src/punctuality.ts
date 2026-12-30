// How punctual a train usually is, from data/punctuality.json.gz: three
// months of DB's own live data, built by scripts/build-punctuality.py. The
// table ships with the server, so lookups are local and need no key. It
// covers trains and S-Bahn in Germany; there is no such archive for trams.

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

/** L long distance, R regional, S S-Bahn. */
export type Kind = "L" | "R" | "S";

export interface UsualPunctuality {
  /** What the numbers describe: this very train, its line at this station, or trains of its kind. */
  basis: "train" | "line" | "kind";
  runs: number;
  /** Chance (0-1) to run and be less than 6 minutes late, DB's own rule. */
  onTime: number;
  within15: number;
  cancelledRuns?: number;
  /** Share (0-1) of runs that are cancelled. */
  cancelledShare?: number;
  typicalDelay?: number;
  /** One run in ten is at least this late. */
  badDelay?: number;
}

/** What became of trains that were this late, this long before a later stop. */
export interface LaterPunctuality {
  cases: number;
  onTime: number;
  within15: number;
  /** Change of the delay by then: the middle 8 in 10 cases. */
  changeLow: number;
  changeTypical: number;
  changeHigh: number;
}

interface Table {
  meta: { format: number; from: string; to: string; source: string; licence: string };
  kinds: Record<string, [number, number, number]>;
  trains: Record<string, string>;
  lines: Record<string, string>;
  later: Record<string, [number, number, number, number, number, number, number, number]>;
}

/** Packing of the table. An older or newer file would decode to believable nonsense, so it is refused. */
const FORMAT = 2;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** One stop of one train: time (2), station (2), stats (7). */
const ENTRY = 11;
const LONG_DISTANCE = new Set(["ICE", "IC", "EC", "ECE", "EN", "NJ", "RJ", "RJX", "TGV", "FLX", "THA", "EST", "D"]);
/** The timetable changes each December; the same train may have moved this much at the same station. */
const MAX_SHIFT_MINUTES = 90;
/** If the station's name is written differently, only the same time will do. */
const SAME_TIME_MINUTES = 3;

const berlinClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function kindOf(mode: string): Kind | undefined {
  if (mode === "HIGHSPEED_RAIL" || mode === "LONG_DISTANCE" || mode === "NIGHT_RAIL") return "L";
  if (mode === "SUBURBAN") return "S";
  if (mode === "REGIONAL_RAIL" || mode === "REGIONAL_FAST_RAIL") return "R";
  return undefined;
}

/** Must match station_key() in scripts/build-punctuality.py. */
export function stationKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/hauptbahnhof/g, "hbf")
    .replace(/\(.*?\)/g, "")
    .replace(/^(s\+u|s|u)\s+/, "")
    .replace(/(?<![\p{L}\p{N}_])(bahnhof|bf|bhf)(?![\p{L}\p{N}_])/gu, "")
    .replace(/[^a-z0-9äöüß]/g, "");
}

/** Must match station_code() in scripts/build-punctuality.py. */
export function stationCode(key: string): string {
  let h = 0;
  for (const char of key) h = (h * 31 + (char.codePointAt(0) ?? 0)) % 4096;
  return ALPHABET[Math.floor(h / 64)] + ALPHABET[h % 64];
}

/** "RE5 (28526)" → "RE5"; "ICE 124" → "ICE", since long-distance trains have no line. */
export function lineKey(name: string, kind: Kind): string {
  const bare = name.replace(/\(.*?\)/g, "").trim();
  return kind === "L" ? (/^[A-Za-z]+/.exec(bare)?.[0].toUpperCase() ?? "") : bare.replace(/\s+/g, "");
}

const digit = (s: string, i: number) => ALPHABET.indexOf(s[i]);
const pair = (s: string, i: number) => digit(s, i) * 64 + digit(s, i + 1);

/** The packed numbers written by stats() in scripts/build-punctuality.py. */
function decode(s: string, at: number): { runs: number; cancelled: number; onTime: number; within15: number; typicalDelay: number; badDelay: number } {
  return {
    runs: pair(s, at), cancelled: digit(s, at + 2), onTime: digit(s, at + 3) / 63, within15: digit(s, at + 4) / 63,
    typicalDelay: digit(s, at + 5) - 2, badDelay: digit(s, at + 6) * 3,
  };
}

const logit = (p: number) => { const q = Math.min(0.995, Math.max(0.005, p)); return Math.log(q / (1 - q)); };
const unlogit = (x: number) => 1 / (1 + Math.exp(-x));

export class PunctualityStore {
  /** e.g. "Sep–Nov 2026" */
  readonly period: string;

  constructor(private readonly table: Table) {
    const month = (ym: string) => new Date(`${ym}-15T12:00:00Z`).toLocaleString("en-GB", { month: "short", timeZone: "UTC" }).slice(0, 3);
    const { from, to } = table.meta;
    this.period = `${month(from)}${from.slice(0, 4) === to.slice(0, 4) ? "" : ` ${from.slice(0, 4)}`}–${month(to)} ${to.slice(0, 4)}`;
  }

  usual(train: { name: string; number?: string; mode: string; stationName: string; scheduled: string }): UsualPunctuality | undefined {
    const kind = kindOf(train.mode);
    if (!kind) return undefined;
    const line = lineKey(train.name, kind);
    const exact = train.number ? this.exactTrain(train.number.replace(/^0+/, ""), line, kind, train.stationName, train.scheduled) : undefined;
    if (exact) return exact;
    const atStation = this.table.lines[`${line}|${stationKey(train.stationName)}`];
    if (atStation) {
      const { cancelled, ...rest } = decode(atStation, 0);
      return { basis: "line", ...rest, cancelledShare: cancelled / 63 };
    }
    const all = this.table.kinds[kind];
    return all && { basis: "kind", runs: all[0], onTime: all[1], within15: all[2] };
  }

  private exactTrain(number: string, line: string, kind: Kind, stationName: string, scheduled: string): UsualPunctuality | undefined {
    const packed = this.table.trains[number];
    if (!packed) return undefined;
    const split = packed.indexOf("|");
    const theirs = packed.slice(0, split);
    // Numbers get reused: after a timetable change this may be another line's train.
    if (kind === "L" ? !LONG_DISTANCE.has(theirs) : theirs !== line) return undefined;
    const [h, m] = berlinClock.format(new Date(scheduled)).split(":").map(Number);
    const minute = h * 60 + m;
    const code = stationCode(stationKey(stationName));
    let best = -1;
    let bestScore = Infinity;
    for (let i = split + 1; i < packed.length; i += ENTRY) {
      const apart = Math.abs(pair(packed, i) - minute);
      const shift = Math.min(apart, 1440 - apart);
      const sameStation = packed.startsWith(code, i + 2);
      if (shift > (sameStation ? MAX_SHIFT_MINUTES : SAME_TIME_MINUTES)) continue;
      const score = shift + (sameStation ? 0 : 1000);
      if (score < bestScore) { best = i; bestScore = score; }
    }
    if (best < 0) return undefined;
    const { cancelled, ...rest } = decode(packed, best + 4);
    return { basis: "train", ...rest, cancelledRuns: cancelled, cancelledShare: cancelled / rest.runs };
  }

  /**
   * The situation alone treats all trains of a kind alike. A train with a
   * better or worse record than the others in that situation is moved
   * accordingly, the more the further away the stop is. Tested on November
   * 2026: 6 to 8% less error than the situation alone.
   */
  later(mode: string, delayNow: number, minutesAhead: number, usual?: UsualPunctuality): LaterPunctuality | undefined {
    const kind = kindOf(mode);
    if (!kind || minutesAhead <= 0) return undefined;
    const b = delayNow <= 2 ? 0 : delayNow <= 5 ? 3 : delayNow <= 10 ? 6 : delayNow <= 20 ? 11 : delayNow <= 30 ? 21 : delayNow <= 60 ? 31 : 61;
    const t = minutesAhead <= 15 ? 15 : minutesAhead <= 30 ? 30 : minutesAhead <= 60 ? 60 : minutesAhead <= 120 ? 120 : 360;
    const row = this.table.later[`${kind}|${b}|${t}`];
    if (!row) return undefined;
    const [cases, onTime, within15, changeLow, changeTypical, changeHigh, mean5, mean15] = row;
    const weight = t === 15 ? 0.5 : t === 30 ? 0.65 : t === 60 ? 0.8 : 1;
    const known = usual && usual.basis !== "kind" ? usual : undefined;
    const moved = (p: number, own: number | undefined, mean: number) => (own === undefined ? p : unlogit(logit(p) + weight * (logit(own) - mean)));
    return {
      cases, changeLow, changeTypical, changeHigh,
      onTime: moved(onTime, known?.onTime, mean5), within15: moved(within15, known?.within15, mean15),
    };
  }
}

const DEFAULT_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "data", "punctuality.json.gz");

/** Reads the table; undefined if it is missing, unreadable or of another format, so the server still works. */
export function loadPunctuality(file: string = DEFAULT_FILE): PunctualityStore | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const table = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")) as Table;
    return table.meta?.format === FORMAT ? new PunctualityStore(table) : undefined;
  } catch {
    return undefined;
  }
}
