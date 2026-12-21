"""Build the dated HS2022 search index from public agency exports, outside production approval."""
import argparse
import csv
from hashlib import sha256
from html import unescape
import json
from pathlib import Path
import re

from .feeds import download_document

ROOT = Path(__file__).resolve().parents[1]
DAY = "2026-12-21"
JP = "https://www.customs.go.jp/tariff/2026_10_31/data/j_{}.htm"
CHAPTERS = [f"{n:02}" for n in range(1, 98) if n != 77]
SOURCES = {
    "un.json": "https://comtradeapi.un.org/files/v1/app/reference/H6.json",
    "us.json": "https://hts.usitc.gov/reststop/exportList?from=0100&to=9799&format=JSON&styles=false",
    "uk.csv": "https://data.api.trade.gov.uk/v1/datasets/uk-tariff-2021-01-01/versions/v4.0.1689/tables/commodities/data?format=csv&download",
    "uk-report.csv": "https://data.api.trade.gov.uk/v1/datasets/uk-tariff-2021-01-01/versions/v4.0.1689/tables/commodities-report/data?format=csv&download",
    **{f"jp{i}.htm": JP.format(i) for i in CHAPTERS},
}


def check(value, message):
    if not value:
        raise ValueError(message)


def clean(text):
    return " ".join(unescape(re.sub(r"<[^>]+>", "", text)).split()).strip(": ")


def japanese(raw, chapter, numbers=None):
    table = raw.decode("cp932")
    stack, heading, found, current = [], None, {}, None
    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", table, re.S):
        cells = re.findall(
            r'<td class="shell_var1_(CSTNO|ITEM_NAME|HSCODE)[^"]*" [^>]*?(?:padding-left:(\d+)em;")?>(.*?)</td>', row, re.S)
        if not cells:
            continue
        check([c[0] for c in cells] == ["CSTNO", "HSCODE", "ITEM_NAME"], "unexpected customs columns")
        code = clean(cells[0][2]).replace(".", "")
        level, label = int(cells[2][1] or "0"), clean(cells[2][2])
        if len(code) == 4:
            stack, heading = [], code
        if code:
            current = code if re.fullmatch(r"[0-9]{6}", code) else None
        suffix = clean(cells[1][2])
        if suffix and numbers is not None:
            check(current and current.startswith(chapter) and re.fullmatch(r"[0-9]{3}", suffix),
                  "orphaned or invalid Japanese suffix")
            numbers.add(current + suffix)
        if not label:
            continue
        stack = stack[:level] + [label]
        if len(code) == 6:
            check(code.startswith(chapter) and code[:4] == heading and code not in found
                  and level + 1 == len(stack) and all(stack), "invalid Japanese hierarchy " + code)
            found[code] = stack
    return found


def english(rows, jp):
    # A US subdivision may be the first numbered child of an unnumbered HS6.
    # Retain only the depth shared with the Japanese HS6 and check all siblings.
    stack, paths = [], {}
    for item in rows:
        code = item["htsno"].replace(".", "")
        stack = stack[:int(item["indent"])] + [clean(item["description"])]
        if len(code) < 6:
            continue
        prefix = code[:6]
        depth = len(jp[prefix]) if prefix in jp else 1
        path = stack[:depth]
        # HTS splits 8424.89 into two parallel national lines with no shared leaf.
        if prefix == "842489":
            check(jp[prefix][-1] == "その他のもの", "changed 842489 leaf")
            path[-1] = "Other"
        check(len(path) == depth and all(path) and paths.setdefault(prefix, path) == path,
              "inconsistent US subdivision " + prefix)
    return paths


def structure(raw):
    check(raw["className"] == "HS2022" and raw["classCode"] == "H6" and raw["more"] is False, "unexpected edition")
    codes = [r["id"] for r in raw["results"] if r["aggrlevel"] == 6 and r["id"] != "999999"]
    check(all(re.fullmatch(r"[0-9]{6}", c) for c in codes) and len(set(codes)) == len(codes) == 5612 and
          len({c[:4] for c in codes}) == 1228 and sorted({c[:2] for c in codes}) == CHAPTERS, "incomplete HS2022")
    return set(codes)


def uk_active(number, suffix, start, end):
    return (re.fullmatch(r"[0-9]{10}", number) and suffix == "80" and start <= DAY
            and (end == "#NA" or end >= DAY))


def uk_prefixes(rows):
    return {r["item_id"][:6] for r in rows if uk_active(r["item_id"], r["suffix"], r["validity_start"], r["validity_end"])}


def uk_numbers(history, report):
    # The versioned commodities table contains superseded rows with open end dates.
    # Only the report for the same release determines which identities to expose.
    recorded = {(r["sid"], r["item_id"]) for r in history
                if uk_active(r["item_id"], r["suffix"], r["validity_start"], r["validity_end"])}
    published = {(r["commodity__sid"], r["commodity__code"]) for r in report
                 if uk_active(r["commodity__code"], r["commodity__suffix"],
                              r["commodity__validity_start"], r["commodity__validity_end"])}
    check(published and published <= recorded, "UK report conflicts with commodity history")
    return {number for _, number in published}


def us_numbers(rows):
    numbers = set()
    for row in rows:
        number = row["htsno"].replace(".", "")
        if not number or len(number) <= 6:
            continue
        check(re.fullmatch(r"[0-9]{8}([0-9]{2})?", number), "unexpected HTS number")
        # Keep the eight-digit rate line, even when only the statistical line is printed.
        # Never infer a ten-digit suffix, including in Chapter 91.
        numbers.update((number[:8], number))
    return numbers


def build(root):
    hashes = {k: sha256((root / k).read_bytes()).hexdigest() for k in SOURCES}
    codes = structure(json.loads((root / "un.json").read_bytes()))
    jp_numbers = set()
    jp = {c: path for ch in CHAPTERS for c, path in japanese((root / f"jp{ch}.htm").read_bytes(), ch, jp_numbers).items()}
    check(jp.keys() == codes - {"271600"}, "Japanese code set changed")
    us_rows = json.loads((root / "us.json").read_bytes())
    us = english(us_rows, jp)
    with ((root / "uk.csv").open(encoding="utf-8-sig", newline="") as history,
          (root / "uk-report.csv").open(encoding="utf-8-sig", newline="") as report):
        gb_numbers = {n for n in uk_numbers(csv.DictReader(history), csv.DictReader(report)) if n[:6] in codes}
    check(len(gb_numbers) == 21296, "unexpected UK publication size")
    gb = {n[:6] for n in gb_numbers}
    check(us.keys() == codes and codes <= gb, "US or UK code set changed")
    results = {}
    for first, last in [("01","24"), ("25","49"), ("50","79"), ("80","97")]:
        # Intern repeated parent labels within a shard, without merging codes or dropping units.
        labels, rows = {}, []
        for code in sorted(c for c in codes if first <= c[:2] <= last):
            paths = [jp.get(code, ["電力"]), us[code]]
            rows.append([code, *[[labels.setdefault(s, len(labels)) for s in path] for path in paths],
                         [c for c, lines in (("JP", jp), ("US", us), ("GB", gb)) if code in lines]])
        results[first + "-" + last] = {"labels": list(labels), "rows": rows}
    # Only reference numbers. UK item identifiers may include intermediate nodes.
    for market, numbers, prefixes in [("JP", jp_numbers, set(jp)), ("US", us_numbers(us_rows), codes),
                                      ("GB", gb_numbers, codes)]:
        check({n[:6] for n in numbers} == prefixes, "national coverage changed in " + market)
        results["numbers-" + market] = sorted(numbers)
    results["sources"] = {"edition": "HS2022", "observedOn": DAY,
                          "documents": [{"url": url, "sha256": hashes[k]} for k, url in SOURCES.items()]}
    return results


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("cache", type=Path)
    parser.add_argument("--fetch", action="store_true", help="Fetch missing publications only")
    parser.add_argument("--out", type=Path, help="Write candidate data here. Default verifies committed output.")
    args = parser.parse_args()
    if args.fetch:
        args.cache.mkdir(parents=True, exist_ok=True)
        for name, url in SOURCES.items():
            path = args.cache / name
            if not path.exists():
                path.write_bytes(download_document(url, 16 * 1024 * 1024))
    result = build(args.cache)
    for name, obj in result.items():
        text = json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n"
        path = (args.out or ROOT / "data" / "hs2022") / (name + ".json")
        if args.out:
            args.out.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        else:
            check(path.read_bytes() == text.encode(), "different snapshot " + name)
    print("HS2022: 5612 distinct codes, 1228 headings, 96 chapters, 100 source hashes")


if __name__ == "__main__":
    main()
