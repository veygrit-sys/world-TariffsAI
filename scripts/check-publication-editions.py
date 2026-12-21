"""Validate official editions and rotating classification evidence without storing originals."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from operations.cli import read_watch
from operations.evidence_watch import SHARDS
from operations.publications import EDITIONS, index_batch
from operations.store import connect, utc


def check_evidence(shard):
    # A slow origin must not consume the edition job's entire time budget.
    try:
        result = subprocess.run(
            [sys.executable, "-m", "operations.evidence_watch", "--shard", str(shard)],
            cwd=ROOT, stdout=subprocess.PIPE, timeout=240, check=True,
        )
        return json.loads(result.stdout)
    except (subprocess.SubprocessError, OSError, ValueError) as exc:
        return {"error": type(exc).__name__, "approved": False, "updatesReviews": False, "updatesCatalog": False}


def summarize_evidence(shard, evidence):
    if "error" in evidence:
        message = "Evidence check incomplete. Retry this shard. " + evidence["error"]
    else:
        counts = evidence["comparisonCounts"]
        total = evidence["documentCount"]
        alerts = total - counts.get("unchanged", 0)
        message = (
            f'{evidence["asOfJst"]} JST. {total} documents checked. '
            f'{alerts} require review across {len(evidence["affectedRules"])} rules. '
            f'{evidence["overdueSourceCount"]} sources overdue across all jobs.\n\n'
        )
        message += " | ".join(
            f"{state} {counts.get(state, 0)}" for state in ("changed", "recovered", "new", "unavailable", "unchanged")
        )
        if alerts:
            message += f"\n\nInspect classificationEvidence in editions-{shard}.json before any manual renewal."
    print(message)
    if path := os.getenv("GITHUB_STEP_SUMMARY"):
        with open(path, "a", encoding="utf-8") as log:
            print(f"### Classification evidence / job {shard}\n\n{message}\n", file=log)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("shard", type=int, choices=range(SHARDS))
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    evidence = check_evidence(args.shard)
    args.output.parent.mkdir(parents=True, exist_ok=True)

    def save(editions):
        report = {"checked": utc(), "editions": editions, "classificationEvidence": evidence}
        args.output.write_text(json.dumps(report, indent=2) + "\n")

    # Preserve the evidence if the separate edition feed or its ledger fails.
    names = sorted(EDITIONS)[args.shard :: SHARDS]
    save({name: {"error": "edition_check_incomplete"} for name in names})
    summarize_evidence(args.shard, evidence)
    with TemporaryDirectory() as tmp:
        db = connect(Path(tmp) / "editions.sqlite", "publication-audit")
        try:
            results = index_batch(db, names, read_watch(None))
            for name, result in results.items():
                if "lines" in result:
                    result.update(
                        dict(
                            db.execute(
                                "SELECT url,hash,checked FROM feeds WHERE id=?", ("PUB-" + name,)
                            ).fetchone()
                        )
                    )
        finally:
            db.close()
    save(results)
    print(json.dumps({name: value.get("lines", value.get("error")) for name, value in results.items()}))
    return int("error" in evidence or any("error" in r for r in results.values()))


if __name__ == "__main__":
    sys.exit(main())
