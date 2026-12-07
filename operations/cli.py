"""python3 -m operations.cli --db private-evidence/trade.sqlite --merchant shop COMMAND"""

import argparse
import csv
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from .catalog import search
from .commerce import ebay_order
from .cycle import run, sync_watch
from .documents import extract
from .feeds import WATCH, download, public_trade, refresh
from .partners import queue, send, signed_receipt
from .store import ROOT, canonical, connect, import_facts, import_workbench, require, transaction, write_fact


def parse(argv):
    p = argparse.ArgumentParser(description="Veygrit merchant customs operations")
    p.add_argument("--db", required=True)
    p.add_argument("--merchant", required=True)
    c = p.add_subparsers(dest="command", required=True)

    def cmd(name, *fields):
        sub = c.add_parser(name)
        for name in fields:
            sub.add_argument(name)
        return sub

    cmd("import", "file")
    sub = cmd("workbench-import", "file")
    sub.add_argument("--revision", type=int, default=1)
    sub = cmd("refresh", "feeds")
    sub.add_argument("--observations")
    sub = cmd("shopify-snapshot", "file")
    sub.add_argument("--shop", required=True)
    cmd("source-review", "order", "fingerprint", "evidence")
    cmd("source-ack", "notice")
    cmd("sources", "country")
    cmd("index-audit")
    sub = cmd("indexes")
    sub.add_argument("--editions", default="all")
    sub.add_argument("--observations")
    sub.add_argument("--originals", help="directory of watcher-verified registered original files")
    sub = cmd("watch")
    sub.add_argument("--observations")
    sub = cmd("search", "country")
    sub.add_argument("--code", default="")
    sub.add_argument("--words", default="")
    sub.add_argument("--scope", choices=("destination", "international"), default="destination")
    sub.add_argument("--offset", type=int, default=0)
    sub = cmd("ocr", "file", "id", "kind")
    sub.add_argument("--languages", default="eng")
    sub.add_argument("--text-output")
    sub = cmd("comtrade", "year", "reporter", "partner", "item", "flow")
    sub = cmd("run")
    sub.add_argument("--date")
    sub = cmd("loop")
    sub.add_argument("--input")
    sub.add_argument(
        "--feeds", default="US-HTS,JP-TARIFF,CN-TARIFF,EU-CN,GB-NOMENCLATURE,US-CSL,UN-HS2022,@published"
    )
    sub.add_argument("--observations")
    sub.add_argument("--comtrade", action="append", default=[], metavar="YEAR,REPORTER,PARTNER,HS,FLOW")
    sub.add_argument("--interval", type=int, default=21600)
    sub.add_argument("--passes", type=int, default=1, help="0 runs continuously")
    sub.add_argument("--output")
    sub = cmd("export", "stage", "file")
    sub.add_argument("--date")
    sub = cmd("enqueue", "service", "subject")
    sub.add_argument("--mode", choices=["test", "live"], required=True)
    sub = cmd("deliver", "key")
    sub.add_argument("--mode", choices=["test", "live"], required=True)
    sub = cmd("receipt", "file", "signature")
    sub = cmd("ebay", "order")
    sub.add_argument("--sandbox", action="store_true")
    sub = cmd("serve")
    sub.add_argument("--port", type=int, default=3021)
    sub.add_argument("--channels-only", action="store_true")
    return p.parse_args(argv)


def read(path):
    return json.loads(Path(path).read_bytes())


def read_watch(path):
    return read(path) if path else json.loads(download(WATCH, 10 * 1024 * 1024))


def market_refresh(db, params):
    result = public_trade(*params)
    with transaction(db):
        db.execute("INSERT OR REPLACE INTO markets VALUES(?,?)", (",".join(params), canonical(result)))
    return result


def save(path, data):
    from tempfile import NamedTemporaryFile

    target = Path(path)
    with NamedTemporaryFile("w", dir=target.parent, prefix=target.name + ".", delete=False, encoding="utf8") as f:
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            f.close()
            os.replace(f.name, target)
        finally:
            Path(f.name).unlink(missing_ok=True)


def run_loop(db, args):
    require(args.interval >= 1 and args.passes >= 0, "invalid loop settings")
    count = 0
    while True:
        errors = {}
        if args.input:
            import_facts(db, read(args.input))
        ledger = None
        try:
            ledger = read_watch(args.observations)
            sync_watch(db, ledger)
        except Exception as e:
            errors["observations"] = type(e).__name__
            with transaction(db):
                db.execute("UPDATE observations SET state='incomplete'")
        from .publications import EDITIONS

        requested = [
            name
            for part in args.feeds.split(",")
            for name in (["PUB-" + key for key in EDITIONS] if part == "@published" else [part])
            if name
        ]
        for feed in dict.fromkeys(requested):
            try:
                refresh(db, feed, ledger)
            except Exception as e:
                errors[feed] = type(e).__name__
        for query in args.comtrade:
            try:
                market_refresh(db, query.split(","))
            except Exception as e:
                errors["comtrade:" + query] = type(e).__name__
        report = run(db)
        if args.output:
            save(args.output, canonical({**report, "acquisitionErrors": errors}) + "\n")
        print(
            canonical(
                {
                    "pass": count + 1,
                    "digest": report["digest"],
                    "stages": len(report["stages"]),
                    "watchedCountries": report["watchedCountries"],
                    "acquisitionErrors": errors,
                }
            ),
            flush=True,
        )
        count += 1
        if args.passes and count >= args.passes:
            return 2 if errors else 0
        time.sleep(args.interval)


def execute(db, args):
    c = args.command
    if c == "import":
        return {"added": import_facts(db, read(args.file))}
    if c == "workbench-import":
        require(args.revision >= 1, "positive revision required")
        out = subprocess.run(
            ["node", str(ROOT / "scripts" / "operations-order.ts"), args.file, str(args.revision)],
            check=True,
            capture_output=True,
            timeout=40,
        )
        return {"added": import_workbench(db, json.loads(out.stdout))}
    if c == "refresh":
        ledger = read_watch(args.observations) if args.observations else None
        return {feed: refresh(db, feed, ledger) for feed in args.feeds.split(",")}
    if c == "shopify-snapshot":
        from .intake import shopify_snapshot

        return shopify_snapshot(db, read(args.file), args.shop)
    if c == "sources":
        from .source_directory import source_directory

        return source_directory(db, args.country)
    if c == "index-audit":
        from .index_audit import audit

        return audit(db)
    if c == "source-review":
        from .holds import review_source

        return review_source(db, args.order, args.fingerprint, read(args.evidence))
    if c == "source-ack":
        from .holds import acknowledge
        from .store import utc

        return acknowledge(db, args.notice, utc())
    if c == "indexes":
        from .publications import EDITIONS, index_batch

        return index_batch(
            db,
            EDITIONS if args.editions == "all" else args.editions.split(","),
            read_watch(args.observations),
            args.originals,
        )
    if c == "watch":
        return {"countries": sync_watch(db, read_watch(args.observations))}
    if c == "search":
        if args.scope == "international":
            from .international import search_hs

            rows, total = search_hs(db, args.country, args.code, args.words, 50, args.offset)
            return {"scope": "international_hs6", "total": total, "offset": args.offset, "rows": rows}
        rows, total = search(db, args.country, args.code, args.words, 50, args.offset)
        for r in rows:
            r["published"] = json.loads(r["published"])
        return {"total": total, "offset": args.offset, "rows": rows}
    if c == "ocr":
        out = extract(args.file, args.id, args.kind, args.languages)
        with transaction(db):
            write_fact(db, out["fact"])
        if args.text_output:
            save(args.text_output, out["text"])
        return out["fact"]
    if c == "comtrade":
        return market_refresh(db, [args.year, args.reporter, args.partner, args.item, args.flow])
    if c == "run":
        return run(db, args.date)
    if c == "export":
        report = run(db, args.date)
        row = next((r for r in report["stages"] if r["id"] == args.stage), None)
        require(row, "unknown stage")
        if Path(args.file).suffix.lower() == ".csv":
            result = row["result"]
            require(args.stage in ("vat", "drawback", "inventory", "licenses"), "use JSON for this stage")
            key = {"vat": "rows", "drawback": "workpapers", "inventory": "lots", "licenses": "balances"}[
                args.stage
            ]
            require(not result.get("exceptions"), "resolve exceptions before CSV export")
            records = result[key]
            require(records, "no workpaper rows")
            buf = io.StringIO()
            writer = csv.DictWriter(buf, fieldnames=list(records[0]))
            writer.writeheader()
            for entry in records:

                def cell(v):
                    val = canonical(v) if isinstance(v, (dict, list)) else str(v)
                    return (
                        "'" + val
                        if isinstance(v, str) and val.startswith(("=", "+", "-", "@", "\t", "\r"))
                        else val
                    )

                writer.writerow({k: cell(v) for k, v in entry.items()})
            save(args.file, buf.getvalue())
        else:
            save(
                args.file,
                canonical(
                    {"cycle": report["digest"], "merchant": report["merchant"], "asOf": report["asOf"], **row}
                )
                + "\n",
            )
        return {"stage": args.stage, "cycle": report["digest"]}
    if c == "enqueue":
        return {"delivery": queue(db, run(db), args.service, args.subject, args.mode)}
    if c == "deliver":
        row = db.execute("SELECT kind FROM deliveries WHERE id=?", (args.key,)).fetchone()
        require(row, "unknown delivery")
        prefix = "VEYGRIT_PARTNER_" + args.mode.upper() + "_" + row[0].upper()
        return {
            "status": send(
                db,
                args.key,
                os.environ.get(prefix + "_URL", ""),
                os.environ.get(prefix + "_SECRET", ""),
                args.mode,
            )
        }
    if c == "receipt":
        raw = Path(args.file).read_bytes()
        return {"status": signed_receipt(db, raw, args.signature)}
    if c == "ebay":
        return {
            "status": ebay_order(
                db,
                args.order,
                os.environ.get("VEYGRIT_EBAY_SANDBOX_TOKEN" if args.sandbox else "VEYGRIT_EBAY_TOKEN", ""),
                args.sandbox,
            )
        }
    if c == "serve":
        from .web import serve

        serve(args.db, args.merchant, args.port, args.channels_only)


def main(argv=None):
    os.umask(0o077)
    args = parse(argv)
    db = connect(args.db, args.merchant)
    try:
        if args.command == "loop":
            return run_loop(db, args)
        result = execute(db, args)
        if args.command == "indexes" and any("error" in item for item in result.values()):
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 2
        if result is not None:
            print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        db.close()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as e:
        print(
            "Operations request failed: " + (str(e) if isinstance(e, ValueError) else type(e).__name__),
            file=sys.stderr,
        )
        sys.exit(1)
