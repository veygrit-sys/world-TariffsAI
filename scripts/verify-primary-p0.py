"""Reconcile the December P0 audit with the published dataset. Never renew a record."""
import argparse
from hashlib import sha256
from html import unescape
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]


def read(path):
    return json.loads((ROOT / path).read_text(encoding="utf-8"))


def require(condition, detail):
    if not condition:
        raise ValueError(detail)


def extract(content):
    if content.startswith(b"%PDF"):
        text = subprocess.run(["pdftotext", "-layout", "-", "-"], input=content,
                              stdout=subprocess.PIPE, check=True, timeout=45).stdout.decode()
    else:
        try:
            text = content.decode()
        except UnicodeDecodeError:
            text = content.decode("cp932")
        # ABF embeds the article in HTML-escaped JSON.
        text = re.sub(r"\\u([a-fA-F0-9]{4})", lambda m: chr(int(m[1], 16)), text)
        text = re.sub(r"<[^>]{1,3000}>", " ", unescape(unescape(text)))
    return " ".join(text.split()).casefold()


def fetch(url):
    with TemporaryDirectory() as root:
        path = Path(root) / "body"
        for _ in range(2):
            response = subprocess.run([
                "curl", "-sSL", "--proto", "=https", "--max-filesize", "25000000",
                "--max-time", "45", "--output", str(path), "--write-out", "%{http_code}", url
            ], capture_output=True, text=True)
            if not response.returncode and response.stdout == "200":
                return path.read_bytes()
            if response.stdout not in {"000", "429", "502", "503", "504", "522"}:
                break
        raise ValueError("HTTP " + response.stdout + " curl " + str(response.returncode))


def check():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--fetch", action="store_true", help="compare public evidence bytes with the audit")
    group.add_argument("--cache", type=Path, help="read evidence files named by SHA-256")
    args = parser.parse_args()
    audit = read("monitoring/primary-p0.json")
    require(audit["productionAuthorized"] is False, "no release authority")
    sources = {s["id"]: s for s in read("data/sources.json")}
    rules = {r["id"]: r for r in read("data/rules.json")}
    reviewed = [row for row in read("data/review-history.json") if row["reviewedOn"] == audit["asOfJst"]]
    for items, key, count in [("sources", "sourceIds", 39), ("rules", "ruleIds", 6)]:
        ids = [row["id"] for row in audit[items]]
        expected = [i for row in reviewed for i in row[key]]
        require(len(set(ids)) == count == len(ids) and sorted(ids) == sorted(expected), key)

    evidence = {}
    for item in audit["sources"]:
        key = item["id"]
        doc = read(item["record"])
        record = next(x for x in doc["sources"] if x["sourceId"] == key)
        require(doc["reviewedOn"] == audit["asOfJst"] and doc["reviewBy"] == sources[key]["reviewBy"], key)
        require(doc["reviewBy"] in (audit["baselineReviewBy"], audit["nextReviewBy"]), key)
        require(record["url"] == sources[key]["url"], key)
        if item["catalogUrl"] != record["url"]:
            require(item["method"] == "official_alternative" and
                    record["previousUrl"] == item["catalogUrl"] and
                    record["url"] == item["evidence"][0]["url"], key)
        require(record["sections"] == item["section"] and item["evidence"], key)
        require(sources[key]["verification"] == "primary_rechecked", key)
        for proof in item["evidence"]:
            digest = proof["sha256"]
            require(re.fullmatch("[a-f0-9]{64}", digest) and proof["markers"] and proof["bytes"] > 0, key)
            evidence.setdefault(proof["url"], []).append((key, proof))
    for row in audit["rules"]:
        rule = rules[row["id"]]
        require(rule["reviewBy"] in (audit["baselineReviewBy"], audit["nextReviewBy"]), row["id"])
        require({k: v for k, v in rule.items() if k not in ("checkedOn", "reviewBy")} == row, row["id"])
    print("39 sources and 6 rule definitions match the dated review")
    if not (args.fetch or args.cache):
        return
    failed = 0
    for url, checks in evidence.items():
        try:
            raw = fetch(url) if args.fetch else (args.cache / checks[0][1]["sha256"]).read_bytes()
            text = extract(raw)
            for key, proof in checks:
                missing = [m for m in proof["markers"] if m.casefold() not in text]
                require(not missing, f"{key} missing {missing}")
                require(len(raw) == proof["bytes"] and sha256(raw).hexdigest() == proof["sha256"],
                        f"{key} bytes changed, review required")
        except (OSError, ValueError, subprocess.SubprocessError) as err:
            failed += 1
            print(url, str(err))
    print(f"{len(evidence)} distinct documents, {failed} require review")
    if failed:
        raise SystemExit(2)


if __name__ == "__main__":
    check()
