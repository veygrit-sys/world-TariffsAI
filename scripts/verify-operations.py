"""Public source check. Only aggregate counts and public URLs leave the temporary workspace."""

import json
from collections import Counter
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from operations.cycle import run, sync_watch
from operations.demo import DATE, NOW, database
from operations.feeds import WATCH, download, public_trade, refresh
from operations.store import connect, utc


def main():
    summary = {"checkedAt": utc(), "sourceResults": {}, "errors": []}
    with tempfile.TemporaryDirectory() as t:
        db = connect(Path(t) / "sources.sqlite", "public-verification")
        ledger = None
        try:
            ledger = json.loads(download(WATCH, 10 * 1024 * 1024))
            summary["watchedCountries"] = sync_watch(db, ledger)
            summary["observationResults"] = dict(
                sorted(Counter(r[0] for r in db.execute("SELECT state FROM observations")).items())
            )
        except Exception as error:
            summary["errors"].append(["official-watch", type(error).__name__])
        for feed in ("US-HTS", "JP-TARIFF", "CN-TARIFF", "EU-CN", "GB-NOMENCLATURE", "GB-9609101000", "US-CSL"):
            try:
                refresh(db, feed, ledger)
                table = "names" if feed == "US-CSL" else "tariffs"
                count = db.execute("SELECT count(*) FROM " + table + " WHERE feed=?", (feed,)).fetchone()[0]
                row = db.execute("SELECT url,checked,hash FROM feeds WHERE id=?", (feed,)).fetchone()
                summary["sourceResults"][feed] = {"rows": count, **dict(row)}
            except Exception as error:
                summary["errors"].append([feed, type(error).__name__])
        try:
            result = public_trade("2023", "392", "842", "TOTAL", "X")
            summary["sourceResults"]["UN-Comtrade"] = {"rows": len(result["rows"]), "url": result["source"]}
        except Exception as error:
            summary["errors"].append(["UN-Comtrade", type(error).__name__])
        db.close()
        demo_db = database()
        a, b = run(demo_db, DATE, NOW), run(demo_db, DATE, NOW)
        if a != b or len(a["stages"]) != 15:
            summary["errors"].append(["sample-cycle", "unstable"])
        summary["sampleStages"] = len(a["stages"])
        demo_db.close()
    out = ROOT / "qa" / "operations-summary.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    if os.getenv("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as log:
            print("| Public source | Indexed rows |\n| --- | ---: |", file=log)
            for source, v in summary["sourceResults"].items():
                print("| " + source + " | " + str(v["rows"]) + " |", file=log)
            print(
                "\nSample operations stages: "
                + str(summary["sampleStages"])
                + ". Sources requiring review: "
                + str(len(summary["errors"]))
                + ".",
                file=log,
            )
    print(json.dumps(summary, ensure_ascii=False))
    return 1 if summary["errors"] else 0


if __name__ == "__main__":
    sys.exit(main())
