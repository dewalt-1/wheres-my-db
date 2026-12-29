"""Builds data/punctuality.json.gz: how punctual each train usually is.

Source: https://huggingface.co/datasets/piebro/deutsche-bahn-data (DB data,
CC BY 4.0). Download a few monthly_processed_data/*.parquet files (about
350 MB each) into a folder, then:

    uv run --with duckdb scripts/build-punctuality.py <folder> [<output file>]

Worth doing after a timetable change (mid-December), once a month or two of
new data exists. "On time" is DB's own rule: less than 6 minutes late. A
cancelled stop counts as not on time.

Chances are smoothed: an exact train with few runs leans on its line at that
station, that on its time of day, that on its kind of train. CALIBRATION was
fitted by building on September and October 2026 and testing on November.
"""
import gzip, json, math, re, sys, tempfile
from pathlib import Path
import duckdb

FOLDER = sys.argv[1]
OUT = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parent.parent / "data" / "punctuality.json.gz"
# Raise this when the packing changes, together with FORMAT in src/punctuality.ts.
FORMAT = 2
MIN_RUNS, MIN_LINE_RUNS, M = 15, 60, 20
# kind -> (slope, shift) on the log-odds, for "within 5 min" and "within 15 min"
CALIBRATION = {"L": ((1, .1), (1, .1)), "R": ((.85, .2), (.85, .3)), "S": ((.9, .1), (.85, .3))}
ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"


def station_key(name):
    """Must match stationKey() in src/punctuality.ts."""
    s = name.lower().replace("hauptbahnhof", "hbf")
    s = re.sub(r"\(.*?\)", "", s)
    s = re.sub(r"^(s\+u|s|u)\s+", "", s)
    s = re.sub(r"\b(bahnhof|bf|bhf)\b", "", s)
    return re.sub(r"[^a-z0-9äöüß]", "", s)


def station_code(key):
    """Two characters that tell a train's stops apart. Must match stationCode() in src/punctuality.ts."""
    h = 0
    for char in key: h = (h * 31 + ord(char)) % 4096
    return ALPHABET[h // 64] + ALPHABET[h % 64]


def calibrated(k, n, parent, how):
    p = min(max((k + M * parent) / (n + M), .005), .995)
    slope, shift = how
    return 1 / (1 + math.exp(-(slope * math.log(p / (1 - p)) + shift)))


def ch(v): return ALPHABET[min(63, max(0, round(v)))]
def ch2(v): v = min(4095, max(0, round(v))); return ALPHABET[v // 64] + ALPHABET[v % 64]


def stats(n, cx, p5, p15, med, p90):
    """7 characters: runs(2) cancelled(1) p5(1) p15(1) median+2(1) p90/3(1); see decode() in src/punctuality.ts."""
    return ch2(n) + ch(cx) + ch(p5 * 63) + ch(p15 * 63) + ch((med or 0) + 2) + ch((p90 or 0) / 3)


c = duckdb.connect()
c.execute(f"""create table s as
select ltrim(train_number,'0') num, train_type ty, replace(coalesce(line_number,''),' ','') line, station_name st,
 (extract(hour from coalesce(departure_planned_time,arrival_planned_time))*60+extract(minute from coalesce(departure_planned_time,arrival_planned_time)))::int pmin,
 case when train_type in ('ICE','IC','EC','ECE','EN','NJ','RJ','RJX','TGV','FLX','THA','EST','D') then 'L' when train_type='S' or line_number like 'S%' then 'S' else 'R' end cat,
 (arrival_is_canceled or departure_is_canceled) canc,
 case when arrival_planned_time is not null then date_diff('minute',arrival_planned_time,arrival_change_time) else date_diff('minute',departure_planned_time,departure_change_time) end dl,
 train_line_ride_id ride, coalesce(arrival_planned_time,departure_planned_time) pt
from read_parquet('{FOLDER}/data-*.parquet')
where not is_additional_stop and has_plan_record and train_type<>'Bus' and station_name is not null and train_number is not null
  and coalesce(departure_planned_time,arrival_planned_time) is not null""")
first, last = c.execute("select strftime(quantile_disc(pt,0.001),'%Y-%m'), strftime(quantile_disc(pt,0.999),'%Y-%m') from s").fetchone()
names = [(r[0], station_key(r[0])) for r in c.execute("select distinct st from s").fetchall()]
c.execute("create table names(st varchar, ns varchar)")
c.executemany("insert into names values (?,?)", names)
AGG = """count(*) n, sum(canc::int) cx, sum((not canc and dl<=5)::int) k5, sum((not canc and dl<=15)::int) k15,
 quantile_cont(dl,0.5) filter (not canc) med, quantile_cont(dl,0.9) filter (not canc) p90"""

kinds = {r[0]: r[1:] for r in c.execute(f"select cat, {AGG} from s group by 1").fetchall()}
hours = {}
for cat, hb, n, cx, k5, k15, med, p90 in c.execute(f"select cat, pmin//180, {AGG} from s group by 1,2").fetchall():
    kn, _, kk5, kk15, _, _ = kinds[cat]
    hours[cat, hb] = ((k5 + M * kk5 / kn) / (n + M), (k15 + M * kk15 / kn) / (n + M))

lines, line_p = {}, {}
for cat, line, ns, n, cx, k5, k15, med, p90 in c.execute(
        f"select cat, case when line='' or cat='L' then ty else line end ln, ns, {AGG} from s join names using(st) group by 1,2,3").fetchall():
    kn, _, kk5, kk15, _, _ = kinds[cat]
    line_p[line, ns] = ((k5 + M * kk5 / kn) / (n + M), (k15 + M * kk15 / kn) / (n + M))
    if n >= MIN_LINE_RUNS and ns:
        how = CALIBRATION[cat]
        lines[f"{line}|{ns}"] = stats(n, 63 * cx / n, calibrated(k5, n, kk5 / kn, how[0]), calibrated(k15, n, kk15 / kn, how[1]), med, p90)

trains, record = {}, []
rows = c.execute(f"""select num, st, mode(cat) cat, mode(case when line='' or cat='L' then ty else line end) ln, any_value(ns) ns, mode(pmin) pm, {AGG}
 from s join names using(st) group by num, st having count(*)>={MIN_RUNS} order by num, pm""").fetchall()
for num, st, cat, ln, ns, pm, n, cx, k5, k15, med, p90 in rows:
    a, b = line_p.get((ln, ns)) or hours[cat, pm // 180], hours[cat, pm // 180]
    parent = [(a[i] + b[i]) / 2 for i in (0, 1)]
    how = CALIBRATION[cat]
    entry = trains.setdefault(num, [ln + "|"])
    p5, p15 = calibrated(k5, n, parent[0], how[0]), calibrated(k15, n, parent[1], how[1])
    entry.append(ch2(pm) + station_code(ns) + stats(n, cx, p5, p15, med, p90))
    record.append((num, st, math.log(p5 / (1 - p5)), math.log(p15 / (1 - p15))))
trains = {k: "".join(v) for k, v in trains.items()}

# Once running: late by b now, t minutes before a later stop. How late there?
# The last two numbers are the usual log-odds of the trains in each group, so
# that a train better or worse than those can be told apart (src/punctuality.ts).
with tempfile.NamedTemporaryFile("w", suffix=".tsv", encoding="utf-8") as tmp:
    tmp.writelines("\t".join(map(str, r)) + "\n" for r in record)
    tmp.flush()
    c.execute("create table u as select * from read_csv(?, header=false, auto_detect=false, delim='\t', quote='', escape='', "
              "columns={'num':'VARCHAR','st':'VARCHAR','l5':'DOUBLE','l15':'DOUBLE'})", [tmp.name])
c.execute("""create table x as select cat, num, st, ride, pt, dl, canc, hash(ride,pt)%4 k from s
 where cat='L' or (cat='R' and hash(ride)%10=0) or (cat='S' and hash(ride)%14=0)""")
later = {}
for cat, b, t, n, p5, p15, lo, md, hi, mu5, mu15 in c.execute("""select a.cat,
 case when a.dl<=2 then 0 when a.dl<=5 then 3 when a.dl<=10 then 6 when a.dl<=20 then 11 when a.dl<=30 then 21 when a.dl<=60 then 31 else 61 end b,
 case when z.pt<=a.pt+interval 15 minute then 15 when z.pt<=a.pt+interval 30 minute then 30 when z.pt<=a.pt+interval 60 minute then 60 when z.pt<=a.pt+interval 120 minute then 120 else 360 end t,
 count(*), avg((not z.canc and z.dl<=5)::int), avg((not z.canc and z.dl<=15)::int),
 quantile_cont(z.dl-a.dl,0.1) filter (not z.canc), quantile_cont(z.dl-a.dl,0.5) filter (not z.canc), quantile_cont(z.dl-a.dl,0.9) filter (not z.canc), avg(u.l5), avg(u.l15)
 from x a join x z on a.ride=z.ride left join u on u.num=z.num and u.st=z.st where z.pt>a.pt and z.pt<=a.pt+interval 6 hour and not a.canc and a.k=0 group by 1,2,3 having count(*)>=300 order by 1,2,3""").fetchall():
    later[f"{cat}|{b}|{t}"] = [n, round(p5, 3), round(p15, 3), round(lo), round(md), round(hi), round(mu5, 2), round(mu15, 2)]

out = {
    "meta": {"format": FORMAT, "from": first, "to": last, "stops": c.execute("select count(*) from s").fetchone()[0],
             "source": "https://huggingface.co/datasets/piebro/deutsche-bahn-data", "licence": "CC BY 4.0, Deutsche Bahn AG"},
    "kinds": {k: [n, round((k5) / n, 3), round(k15 / n, 3)] for k, (n, cx, k5, k15, med, p90) in kinds.items()},
    "trains": trains, "lines": lines, "later": later,
}
raw = json.dumps(out, ensure_ascii=False, separators=(",", ":")).encode()
OUT.parent.mkdir(exist_ok=True)
OUT.write_bytes(gzip.compress(raw, 9, mtime=0))
print(out["meta"], "| trains", len(trains), "stops", len(rows), "| lines", len(lines), "| later", len(later),
      f"| {len(raw)/1e6:.1f} MB, packed {OUT.stat().st_size/1e6:.1f} MB")
print("ICE 124:", trains.get("124"), "| ICE at Köln:", lines.get("ICE|kölnhbf"), "| kinds", out["kinds"])
