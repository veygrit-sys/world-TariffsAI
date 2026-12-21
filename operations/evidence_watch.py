"""Rotate through public classification evidence approaching review, without renewing it."""

import argparse
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
import json

from .classification_audit import ROOT, audit, compare_documents, with_review_evidence
from .feeds import download_document

SHARDS = 4
WINDOW = 30
JST = timezone(timedelta(hours=9))


def select_sources(catalog, reviews, as_of, shard=None):
    """Choose by fragment-free URL so shared files belong to just one job."""
    if shard is not None and shard not in range(SHARDS):
        raise ValueError("Invalid publication shard")
    entries = [
        row for row in reviews["entries"]
        if row["decision"] == "verified" and date.fromisoformat(row["checkedOn"]) <= as_of
        and (date.fromisoformat(row["reviewBy"]) - as_of).days <= WINDOW
    ]
    due = {row["id"]: row["reviewBy"] for row in entries}
    # Pending markers may accelerate an original already in the registry,
    # never introduce an arbitrary download or accelerate its supplements.
    originals = {row["id"]: row["url"] for row in catalog["sources"]}
    daily = set()
    for row in entries:
        if pending := row.get("pendingOriginalUrl"):
            if pending != originals.get(row["id"]):
                raise ValueError("Pending original does not match registered URL")
            daily.add(pending.split("#")[0])
    selected = []
    for row in with_review_evidence(catalog, {"entries": entries})["sources"]:
        if row["id"] not in due:
            continue
        url = row["url"]
        slot = int.from_bytes(sha256(url.encode()).digest(), "big")
        if shard is not None and slot % SHARDS != shard:
            continue
        if url in daily or (slot // SHARDS) % 7 == as_of.weekday():
            selected.append(row)
    return selected, due


def watch(catalog, reviews, baseline, as_of, fetch, shard=None, workers=3):
    sources, due = select_sources(catalog, reviews, as_of, shard)
    report = audit({**catalog, "sources": sources}, fetch, workers=workers)
    selected = {row["urlSha256"] for row in report["documents"]}
    # Exclude off-cycle URLs before comparison. They have not been removed.
    previous = {row["urlSha256"]: row for row in baseline["documents"] if row["urlSha256"] in selected}
    comparison = compare_documents(report, {"documents": list(previous.values())})
    affected = {}
    for doc in report["documents"]:
        key = doc["urlSha256"]
        doc["comparison"] = comparison["byUrlSha256"][key]
        doc["previousState"] = previous.get(key, {}).get("state")
        doc["previousSha256"] = previous.get(key, {}).get("sha256")
        if doc["comparison"] == "unchanged":
            continue
        doc["ruleIds"] = []
        for rule in catalog["rules"]:
            if not set(rule["sourceIds"]).isdisjoint(doc["ids"]):
                doc["ruleIds"].append(rule["id"])
                affected[rule["id"]] = {k: rule[k] for k in ("id", "country", "hs6")}
    return dict(
        report, asOfJst=as_of.isoformat(), shard=shard, reviewWindowDays=WINDOW,
        baselineAsOfJst=baseline.get("asOfJst"), dueSourceCount=len(due),
        overdueSourceCount=sum(day < as_of.isoformat() for day in due.values()),
        reviewBy={s["id"]: due[s["id"]] for s in sources},
        comparisonCounts=comparison["counts"], affectedRules=list(affected.values()),
        updatesReviews=False,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--as-of", type=date.fromisoformat, help="JST selection date, defaults to today")
    parser.add_argument("--shard", type=int, choices=range(SHARDS), help="Defaults to all jobs for the day")
    parser.add_argument("--workers", type=int, choices=range(1, 6), default=3)
    args = parser.parse_args()
    catalog = json.loads((ROOT / "data/classification-catalog.json").read_bytes())
    reviews = json.loads((ROOT / "data/classification-reviews.json").read_bytes())
    baseline = json.loads((ROOT / "monitoring/classification-p0.json").read_bytes())
    report = watch(catalog, reviews, baseline, args.as_of or datetime.now(JST).date(),
                   download_document, args.shard, args.workers)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
