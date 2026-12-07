"""Validate one shard of official editions and save only counts, hashes and errors."""

import argparse
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from operations.cli import read_watch
from operations.publications import EDITIONS, index_batch
from operations.store import connect, utc


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("shard", type=int, choices=range(4))
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory() as tmp:
        db = connect(Path(tmp) / "editions.sqlite", "publication-audit")
        try:
            names = sorted(EDITIONS)[args.shard :: 4]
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
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({"checked": utc(), "editions": results}, indent=2) + "\n")
    print(json.dumps({name: value.get("lines", value.get("error")) for name, value in results.items()}))
    return int(any("error" in r for r in results.values()))


if __name__ == "__main__":
    sys.exit(main())
