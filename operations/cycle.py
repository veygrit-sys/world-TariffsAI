"""Run the fifteen trade operations in a single, repeatable merchant snapshot."""

import json
from datetime import datetime, timezone
from .catalog import catalog_work, impact, screening
from .feeds import freshness
from .ledgers import inventory_and_claims, licenses, market, origins, vat_returns
from .partners import filings
from .store import (
    COUNTRIES,
    COUNTRY_NAMES,
    EU,
    business_day,
    canonical,
    day,
    digest,
    facts,
    require,
    sha,
    transaction,
)

LABELS = [
    ("classification", "国別の商品分類"),
    ("tariffs", "公表税率と根拠"),
    ("impact", "改正の影響を受ける商品・注文"),
    ("cart", "購入前の関税概算"),
    ("commerce", "EC注文の取込"),
    ("vat", "IOSS登録・月次申告資料"),
    ("screening", "取引先の制裁リスト照合"),
    ("documents", "通関書類の読取"),
    ("customs", "通関業者への申告依頼"),
    ("security", "貨物の事前申告依頼"),
    ("licenses", "輸出許可の使用残高"),
    ("origin", "FTA原産地と仕入先証明"),
    ("drawback", "関税還付の請求資料"),
    ("inventory", "保税在庫の入出庫"),
    ("market", "貿易統計と取引先分析"),
]


def sync_watch(db, ledger):
    from .source_directory import save_observed_documents

    require(
        isinstance(ledger, dict) and ledger.get("version") == 1 and isinstance(ledger.get("countries"), dict),
        "invalid observation ledger",
    )
    rows = ledger["countries"]
    require(COUNTRIES <= set(rows), "incomplete global observation ledger")
    with transaction(db):
        for c in sorted(COUNTRIES):
            r = rows[c]
            stamp = r["attemptedAt"]
            observed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
            require(
                observed.tzinfo is not None
                and r["result"] in ("baseline", "changed", "unchanged", "incomplete", "manual"),
                "invalid observation",
            )
            h = r.get("fingerprint")
            if h is not None:
                sha(h)
            prev = db.execute("SELECT * FROM observations WHERE country=?", (c,)).fetchone()
            if prev:
                previous = datetime.fromisoformat(prev["stamp"].replace("Z", "+00:00"))
                if previous > observed:
                    continue
                if previous == observed:
                    require(prev["hash"] == h, "conflicting observation at the same timestamp")
                    if prev["state"] != "incomplete" or r["result"] == "incomplete":
                        if (
                            prev["state"] == r["result"]
                            and not db.execute(
                                "SELECT 1 FROM observed_documents WHERE country=? LIMIT 1", (c,)
                            ).fetchone()
                        ):
                            save_observed_documents(db, c, r)
                        continue
            save_observed_documents(db, c, r)
            if prev and prev["hash"] and h and prev["hash"] != h:
                db.execute(
                    "INSERT OR IGNORE INTO changes VALUES(?,?,?,?,?,?)",
                    ("official-watch-" + c, "", c, stamp, prev["hash"], h),
                )
            db.execute("INSERT OR REPLACE INTO observations VALUES(?,?,?,?)", (c, stamp, h, r["result"]))
    return len(COUNTRIES)


def destination_coverage(db, now):
    observations = {r["country"]: r for r in db.execute("SELECT * FROM observations")}
    indexes = {}
    for region, feed in db.execute("SELECT DISTINCT country,feed FROM tariffs ORDER BY feed"):
        for country in EU if region == "EU" else [region]:
            indexes.setdefault(country, []).append(feed)
    for feed, country in db.execute("SELECT feed,country FROM publication_members ORDER BY feed"):
        indexes.setdefault(country, []).append(feed)
    coverage = {}
    for country in sorted(COUNTRIES):
        row = observations.get(country)
        status = "unobserved"
        if row:
            status = row["state"]
            if status in ("baseline", "unchanged", "changed") and not freshness(
                {"checked": row["stamp"], "error": None}, now, 12 if country in ("US", "JP", "CN") else 36
            ):
                status = "overdue"
        coverage[country] = {
            "name": COUNTRY_NAMES[country],
            "status": status,
            "attemptedAt": row["stamp"] if row else None,
            "indexedFeeds": indexes.get(country, []),
        }
    return coverage


def run(db, asof=None, now=None):
    now = now or datetime.now(timezone.utc)
    asof = day(asof or business_day(now))
    with transaction(db):
        f = facts(db)
        from .holds import update_holds

        update_holds(db, f["order"].values(), now)
        classification, tariffs, quotes = catalog_work(db, f, asof, now)
        changed = impact(db, f, asof)
        commerce = [dict(r) for r in db.execute("SELECT channel,id,stamp FROM channel_orders ORDER BY channel,id")]
        vat = vat_returns(f, asof)
        vat["registrationCases"] = list(f["registrationCase"].values())
        screened = screening(db, f, now)
        docs = list(f["document"].values())
        customs = filings(f, asof, "customs")
        security = filings(f, asof, "security")
        license_results = licenses(f, asof)
        origin_results = origins(f, asof)
        claims, stock = inventory_and_claims(f, asof)
        markets = {
            "licensedRecords": market(f, asof),
            "publicSeries": [json.loads(r[0]) for r in db.execute("SELECT body FROM markets ORDER BY scope")],
        }
        results = [
            classification,
            tariffs,
            changed,
            quotes,
            commerce,
            vat,
            screened,
            docs,
            customs,
            security,
            license_results,
            origin_results,
            claims,
            stock,
            markets,
        ]
        report = {
            "merchant": db.execute("SELECT merchant FROM owner").fetchone()[0],
            "asOf": asof,
            "feedStatus": [
                dict(r) for r in db.execute("SELECT id,url,checked,hash,error FROM feeds ORDER BY id")
            ],
            "channelIntakes": [
                json.loads(r[0]) for r in db.execute("SELECT body FROM channel_intakes ORDER BY channel,id")
            ],
            "sourceHolds": [
                dict(r)
                for r in db.execute(
                    "SELECT id,country,status,observed FROM order_source_state WHERE status!='active' ORDER BY id"
                )
            ],
            "sourceInbox": [
                {
                    **json.loads(r["body"]),
                    "id": r["id"],
                    "created": r["created"],
                    "acknowledged": r["acknowledged"],
                }
                for r in db.execute("SELECT * FROM source_notices ORDER BY created,id")
            ],
            "partnerDeliveries": [
                dict(r)
                for r in db.execute(
                    "SELECT id,kind,subject,mode,status,receipt FROM deliveries ORDER BY kind,subject,id"
                )
            ],
            "partnerResults": [json.loads(r[0]) for r in db.execute("SELECT body FROM receipts ORDER BY id")],
            "watchedCountries": db.execute("SELECT count(*) FROM observations").fetchone()[0],
            "destinationCoverage": destination_coverage(db, now),
            "stages": [
                {"number": n, "id": key, "title": title, "result": v}
                for n, ((key, title), v) in enumerate(zip(LABELS, results, strict=True), 1)
            ],
        }
        h = digest(report)
        db.execute("INSERT OR IGNORE INTO cycles VALUES(?,?,?,?)", (h, asof, now.isoformat(), canonical(report)))
    return {"digest": h, **report}
