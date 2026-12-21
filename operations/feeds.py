"""Acquire public publications. A downloaded or indexed line remains a reference."""

import hashlib
import json
import re
import sqlite3
import unicodedata
from contextlib import closing
from datetime import datetime, timezone, timedelta
from http.client import IncompleteRead
from time import sleep
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler
from .store import canonical, code, country, digest, require, sha, transaction, utc

CSL = "https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.json"
WATCH = "https://raw.githubusercontent.com/veygrit-sys/world-TariffsAI/official-source-watch/monitoring/observations.json"
UK = "https://www.trade-tariff.service.gov.uk/uk/api/commodities/"
COMTRADE = "https://comtradeapi.un.org/public/v1/preview/C/A/HS"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def read_http(request, consume, timeout=35):
    """Retry a transient public read once, including interruptions during the body."""
    require(urlsplit(request.full_url).scheme == "https", "HTTPS required")
    retry = request.get_method() in ("GET", "HEAD") and not request.has_header("Authorization")
    opener = build_opener(NoRedirect())
    while True:
        delay = 0.7
        try:
            with opener.open(request, timeout=timeout) as response:
                return consume(response)
        except HTTPError as error:
            if not retry or error.code not in (408, 429, 500, 502, 503, 504):
                raise
            wait = (error.headers or {}).get("Retry-After")
            if wait is not None:
                # Leave longer waits and HTTP dates to the next monitoring cycle.
                if not re.fullmatch(r"[0-5]", wait.strip()):
                    raise
                delay = max(delay, int(wait))
            elif error.code == 429:
                raise
            error.close()
        except IncompleteRead as error:
            if not retry:
                raise OSError("incomplete publication") from error
        except (TimeoutError, ConnectionError, URLError) as error:
            cause = error.reason if isinstance(error, URLError) else error
            if not retry or not isinstance(cause, (TimeoutError, ConnectionError)):
                raise
        retry = False
        sleep(delay)


def download(url, limit=64 * 1024 * 1024, headers=None):
    request = Request(
        url, headers={"Accept": "application/json", "User-Agent": "Veygrit-Customs/1", **(headers or {})}
    )

    def read_body(response):
        require(response.status == 200, "expected complete publication")
        length = response.headers.get("Content-Length")
        if length is not None:
            require(length.isdecimal() and int(length) <= limit, "invalid or oversized publication length")
        data = response.read(limit + 1)
        require(len(data) <= limit, "publication too large")
        # A bounded HTTPResponse.read() may silently return a truncated body.
        if length is not None and len(data) != int(length):
            raise IncompleteRead(b"")
        # Some publishers attach a full Content-Range to a 200 response.
        content_range = response.headers.get("Content-Range")
        if content_range is not None:
            require(content_range.lower() == f"bytes 0-{len(data) - 1}/{len(data)}", "partial publication")
        return data

    return read_http(request, read_body)


def download_document(url, limit=64 * 1024 * 1024):
    # Ask for the published representation even when a server labels files as generic binary.
    return download(url, limit, {"Accept": "*/*"})


def norm(s):
    value = unicodedata.normalize("NFKD", s.casefold())
    value = "".join(c for c in value if not unicodedata.combining(c))
    return " ".join("".join(c if c.isalnum() else " " for c in value).split())


def freshness(row, now, hours=36):
    if not row or row["error"] or not row["checked"]:
        return False
    age = now - datetime.fromisoformat(row["checked"].replace("Z", "+00:00"))
    return timedelta(minutes=-5) <= age <= timedelta(hours=hours)


def us_lines(data):
    tree = {}
    seen = {}
    for v in data:
        indent = int(v.get("indent") or 0)
        require(0 <= indent <= 30, "invalid tariff indentation")
        tree = {i: label for i, label in tree.items() if i < indent}
        label = v["description"].strip()
        if label:
            tree[indent] = label
        item = v["htsno"].replace(".", "").strip()
        if not re.fullmatch(r"\d{8}|\d{10}", item):
            continue
        description = " / ".join(tree.values())
        columns = {
            k: v.get(k)
            for k in (
                "general",
                "special",
                "other",
                "units",
                "footnotes",
                "additionalDuties",
                "addiitionalDuties",
                "quotaQuantity",
            )
            if v.get(k)
        }
        old = seen.setdefault(item, [])
        entry = [description, columns]
        if entry not in old:
            old.append(entry)
    return [
        (item, " | ".join(v[0] for v in alternatives), [v[1] for v in alternatives])
        for item, alternatives in seen.items()
    ]


def gb_line(doc, expected):
    target = doc["data"]
    attrs = target["attributes"]
    require(
        attrs.get("declarable") is True and attrs["goods_nomenclature_item_id"] == expected,
        "not a declarable GB commodity",
    )
    includes = {(v["type"], v["id"]): v for v in doc["included"]}

    def related(ref):
        return includes[(ref["type"], ref["id"])]["attributes"]

    labels = [
        related(v).get("description_plain") or related(v)["description"]
        for v in target["relationships"]["ancestors"]["data"]
    ]
    labels.append(attrs.get("description_plain") or attrs["description"])
    measures = []
    for ref in target["relationships"]["import_measures"]["data"]:
        m = includes[("measure", ref["id"])]
        rel = m["relationships"]
        duty = rel.get("duty_expression", {}).get("data")
        area = rel["geographical_area"]["data"]["id"]
        measures.append(
            {
                "id": m["id"],
                "type": related(rel["measure_type"]["data"])["description"],
                "area": area,
                "published": related(duty)["base"] if duty else None,
                "from": m["attributes"].get("effective_start_date"),
                "through": m["attributes"].get("effective_end_date"),
                "relationships": {
                    k: v.get("data")
                    for k, v in rel.items()
                    if k not in ("duty_expression", "geographical_area", "measure_type")
                },
            }
        )
    return [(expected, " / ".join(labels), sorted(measures, key=lambda r: r["id"]))]


def install_lines(db, feed, dest, url, raw_hash, rows, stamp):
    require(bool(rows) and len({r[0] for r in rows}) == len(rows), "empty or duplicate tariff publication")
    with transaction(db):
        if newer_publication_exists(db, feed, stamp):
            return db.execute("SELECT count(*) FROM tariffs WHERE feed=?", (feed,)).fetchone()[0]
        prior = dict(db.execute("SELECT code,hash FROM tariffs WHERE feed=?", (feed,)))
        new = {}
        for item, description, measures in rows:
            code(item)
            h = digest([description, measures])
            new[item] = h
            db.execute(
                "INSERT OR REPLACE INTO tariffs VALUES(?,?,?,?,?,?)",
                (feed, dest, item, description, canonical(measures), h),
            )
        if prior:
            for item in prior.keys() | new.keys():
                if prior.get(item) != new.get(item):
                    db.execute(
                        "INSERT OR REPLACE INTO changes VALUES(?,?,?,?,?,?)",
                        (feed, item, dest, stamp, prior.get(item), new.get(item)),
                    )
                if item not in new:
                    db.execute("DELETE FROM tariffs WHERE feed=? AND code=?", (feed, item))
        set_feed(db, feed, url, raw_hash, stamp)
    return len(rows)


def set_feed(db, feed, url, h, stamp):
    db.execute("INSERT OR REPLACE INTO feeds VALUES(?,?,?,?,NULL)", (feed, url, stamp, h))


def newer_publication_exists(db, feed, stamp):
    return (
        db.execute("SELECT 1 FROM feeds WHERE id=? AND julianday(checked)>julianday(?)", (feed, stamp)).fetchone()
        is not None
    )


def confirm_cached_lines(db, feed, stamp):
    db.execute(
        "UPDATE feeds SET checked=?,error=NULL WHERE id=? AND julianday(checked)<=julianday(?)",
        (stamp, feed, stamp),
    )
    return db.execute("SELECT count(*) FROM tariffs WHERE feed=?", (feed,)).fetchone()[0]


def install_screening(db, data, url, h, stamp):
    rows = []
    for p in data["results"]:
        name = p["name"]
        party = str(p.get("id") or p.get("entity_number") or digest([p["source"], name, p.get("addresses")]))
        names = [name, *(p.get("alt_names") or [])]
        for value in names:
            if isinstance(value, str) and norm(value):
                rows.append(("US-CSL", party, value, norm(value), p["source"]))
    require(bool(rows), "empty screening list")
    with transaction(db):
        if newer_publication_exists(db, "US-CSL", stamp):
            return db.execute("SELECT count(*) FROM names WHERE feed='US-CSL'").fetchone()[0]
        db.execute("DELETE FROM names WHERE feed='US-CSL'")
        db.executemany("INSERT OR IGNORE INTO names VALUES(?,?,?,?,?)", rows)
        set_feed(db, "US-CSL", url, h, stamp)
    return len(rows)


def refresh(db, feed, ledger=None):
    require(re.fullmatch(r"[A-Z]{2,6}-[A-Z0-9]{2,12}", feed), "invalid feed name")
    path = db.execute("PRAGMA database_list").fetchone()["file"]
    if not path:
        return acquire(db, feed, ledger)
    # A separate SQLite reservation survives process concurrency and releases on a crash.
    # Network and PDF work must leave the merchant's orders database available to readers.
    source_group = feed.partition("-")[0]
    with closing(sqlite3.connect(path + ".refresh-" + source_group, timeout=180, isolation_level=None)) as lock:
        lock.execute("BEGIN EXCLUSIVE")
        try:
            return acquire(db, feed, ledger)
        finally:
            lock.rollback()


def acquire(db, feed, ledger):
    stamp = utc()
    try:
        if re.fullmatch(r"SIGNED-[A-Z]{2}", feed):
            import subprocess
            from .store import ROOT

            dest = country(feed[7:])
            response = subprocess.run(
                ["node", str(ROOT / "scripts" / "operations-signed.ts"), dest],
                capture_output=True,
                check=True,
                timeout=90,
            )
            pack = json.loads(response.stdout)
            snap = pack["snapshot"]
            buckets = {}
            for line in pack["lines"]:
                if len(line["code"]) > 6:
                    item = {
                        **line,
                        "availableFrom": snap["availableFrom"],
                        "availableThrough": snap["availableThrough"],
                    }
                    buckets.setdefault(line["code"], []).append(item)
            rows = [
                (c, " / ".join(dict.fromkeys(r["reference"] for r in entries)), entries)
                for c, entries in buckets.items()
            ]
            return install_lines(db, feed, dest, snap["sourceUrl"], snap["sha256"], rows, stamp)
        if feed == "UN-HS2022":
            from .international import refresh_hs

            return refresh_hs(db)
        if feed.startswith("PUB-"):
            from .publications import index_publication

            return index_publication(db, feed, ledger)
        if feed in ("JP-TARIFF", "CN-TARIFF", "GB-NOMENCLATURE", "EU-CN") or re.fullmatch(r"JP-\d{2}", feed):
            from .national import refresh_national

            return refresh_national(db, feed, ledger)
        if feed == "US-HTS":
            watch = ledger if ledger is not None else json.loads(download(WATCH, 10 * 1024 * 1024))
            us = watch["countries"]["US"]
            require(
                us.get("result") in ("changed", "unchanged", "baseline") and not us["failures"],
                "US watcher requires review",
            )
            require(
                freshness({"checked": us["observedAt"], "error": None}, datetime.now(timezone.utc), 12),
                "US observation expired",
            )
            asset = next(v for v in us["documents"] if v["kind"] == "base_schedule")
            url = asset["url"]
            require(
                re.fullmatch(
                    r"https://www\.usitc\.gov/sites/default/files/tata/hts/hts_[a-zA-Z0-9_]+_json\.json", url
                ),
                "unexpected US publication",
            )
            raw = download(url)
            h = hashlib.sha256(raw).hexdigest()
            require(h == sha(asset["sha256"]), "US publication hash differs from the watcher")
            rows = us_lines(json.loads(raw))
            require(len(rows) > 1000, "incomplete US schedule")
            return install_lines(db, feed, "US", url, h, rows, us["observedAt"])
        if feed.startswith("GB-") and re.fullmatch(r"\d{10}", feed[3:]):
            url = UK + feed[3:]
            raw = download(url)
            rows = gb_line(json.loads(raw), feed[3:])
            return install_lines(db, feed, "GB", url, hashlib.sha256(raw).hexdigest(), rows, stamp)
        require(feed == "US-CSL", "unknown feed")
        raw = download(CSL, 128 * 1024 * 1024)
        data = json.loads(raw)
        require(len(data["results"]) > 1000, "incomplete consolidated screening list")
        return install_screening(db, data, CSL, hashlib.sha256(raw).hexdigest(), stamp)
    except Exception:
        with transaction(db):
            db.execute(
                "INSERT INTO feeds(id,error) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET error=excluded.error",
                (feed, "refresh_failed"),
            )
        raise


def public_trade(period, reporter, partner, item, flow):
    require(
        re.fullmatch(r"20\d{2}", period)
        and re.fullmatch(r"\d{1,3}", reporter)
        and re.fullmatch(r"\d{1,3}", partner)
        and (item == "TOTAL" or re.fullmatch(r"\d{2}|\d{4}|\d{6}", item))
        and flow in ("X", "M"),
        "invalid Comtrade scope",
    )
    params = {
        "period": period,
        "reporterCode": reporter,
        "partnerCode": partner,
        "cmdCode": item,
        "flowCode": flow,
        "partner2Code": "0",
        "customsCode": "C00",
        "motCode": "0",
        "maxRecords": "1",
    }
    url = COMTRADE + "?" + urlencode(params)
    raw = download(url, 1024 * 1024)
    obj = json.loads(raw)
    require(isinstance(obj.get("data"), list) and not obj.get("error"), "Comtrade unavailable")
    rows = []
    for r in obj["data"]:
        require(
            str(r["period"]) == period
            and str(r["reporterCode"]) == reporter
            and str(r["partnerCode"]) == partner
            and r["cmdCode"] == item
            and r["flowCode"] == flow
            and r.get("partner2Code") == 0
            and r.get("customsCode") == "C00"
            and r.get("motCode") == 0,
            "Comtrade scope differs",
        )
        rows.append(
            {
                k: r.get(k)
                for k in (
                    "period",
                    "reporterCode",
                    "reporterISO",
                    "reporterDesc",
                    "partnerCode",
                    "partnerISO",
                    "partnerDesc",
                    "flowCode",
                    "cmdCode",
                    "primaryValue",
                    "netWgt",
                    "isReported",
                )
            }
        )
    return {
        "source": url,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "checked": utc(),
        "valueCurrency": "USD",
        "rows": rows,
    }
