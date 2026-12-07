"""Public aggregate for installed editions with separate watcher and HS6 counts."""

from collections import Counter
from datetime import datetime, timezone
from .cycle import destination_coverage
from .publications import EDITIONS, REGISTRY
from .store import COUNTRIES, EU

BASE = {
    "US-HTS": ["US"],
    "JP-TARIFF": ["JP"],
    "CN-TARIFF": ["CN"],
    "EU-CN": sorted(EU),
    "GB-NOMENCLATURE": ["GB"],
}


def audit(db):
    now = datetime.now(timezone.utc)
    editions, searchable = [], set()
    for feed, location, checked, h, error in db.execute(
        "SELECT id,url,checked,hash,error FROM feeds ORDER BY id"
    ):
        hash_kind = "ordered_document_set" if feed in ("JP-TARIFF", "CN-TARIFF") else "original_bytes"
        if feed in BASE:
            markets = BASE[feed]
            scope = "customs_union" if feed == "EU-CN" else "national"
        elif feed.startswith("PUB-") and feed[4:] in EDITIONS:
            source_id, profile = EDITIONS[feed[4:]]
            source = REGISTRY[source_id]
            if profile.startswith("group-"):
                hash_kind = "ordered_document_set"
            scope = "statistical" if feed == "PUB-HK" else source["scope"]
            markets = [
                r[0]
                for r in db.execute(
                    "SELECT country FROM publication_members WHERE feed=? ORDER BY country", (feed,)
                )
            ]
        else:
            continue
        lines, chapters = db.execute(
            "SELECT count(*),count(DISTINCT substr(code,1,2)) FROM tariffs WHERE feed=?", (feed,)
        ).fetchone()
        if lines:
            searchable.update(markets)
            editions.append(
                {
                    "feed": feed,
                    "scope": scope,
                    "markets": markets,
                    "codes": lines,
                    "chapters": chapters,
                    "source": location,
                    "sha256": h,
                    "digestKind": hash_kind,
                    "checked": checked,
                    "refreshError": error,
                }
            )
    statuses = Counter(v["status"] for v in destination_coverage(db, now).values())
    hs6 = db.execute("SELECT count(*) FROM international_hs").fetchone()[0]
    return {
        "checkedAt": now.isoformat(timespec="seconds"),
        "watcherDestinations": db.execute("SELECT count(*) FROM observations").fetchone()[0],
        "observationStatus": dict(sorted(statuses.items())),
        "nationalOrCommonPublicationMarkets": len(searchable),
        "marketsWithoutSuchAnIndex": sorted(COUNTRIES - searchable),
        "indexedEditions": len(editions),
        "editionCodeRows": sum(e["codes"] for e in editions),
        "internationalHs2022Codes": hs6,
        "internationalReferenceDestinations": len(COUNTRIES) if hs6 else 0,
        "editions": editions,
    }
