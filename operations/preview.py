"""Private bridge for the existing localhost customs workbench."""

import argparse
import json
import sys
from pathlib import Path
from . import demo
from .cycle import run
from .store import connect, require
from .web import api, local_import


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--db")
    parser.add_argument("--merchant")
    parser.add_argument(
        "--path", required=True, choices=("/api/operations", "/api/operations/catalog", "/api/operations/import")
    )
    parser.add_argument("--query", default="")
    args = parser.parse_args()
    require(bool(args.db) == bool(args.merchant), "merchant and database must be supplied together")
    if args.db:
        require(Path(args.db).is_file(), "merchant workspace not initialized")
        db = connect(args.db, args.merchant)
        try:
            result = (
                local_import(db, sys.stdin.buffer.read(1024 * 1024 + 1))
                if args.path == "/api/operations/import"
                else api(db, args.path, args.query)
            )
        finally:
            db.close()
    else:
        require(args.path != "/api/operations/import", "select a merchant database for import")
        db = demo.database()
        try:
            result = (
                {"mode": "demo", "report": run(db, demo.DATE, demo.NOW)}
                if args.path == "/api/operations"
                else api(db, args.path, args.query, "demo")
            )
        finally:
            db.close()
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
