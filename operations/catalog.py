"""Product and order queries over separately acquired publications and recorded tariff reviews."""

import json
from collections import defaultdict
from difflib import SequenceMatcher
from .feeds import freshness, norm
from .store import EU, business_day, code, country, digest, require


def search(db, destination, hint="", words="", limit=50, offset=0):
    country(destination)
    require(1 <= limit <= 100 and 0 <= offset <= 100000, "invalid page")
    where, args = (
        (["country IN (?,?)"], [destination, "EU"]) if destination in EU else (["country=?"], [destination])
    )
    where[0] = "(" + where[0] + " OR feed IN (SELECT feed FROM publication_members WHERE country=?))"
    args.append(destination)
    if hint:
        code(hint)
        where.append("code LIKE ?")
        args.append(hint + "%")
    elif words:
        terms = [t for t in norm(words).split() if len(t) > 1][:8]
        if not terms:
            return [], 0
        for word in terms:
            where.append(
                "(lower(description) LIKE ? OR (feed IN ('PUB-KR','PUB-NC','PUB-CHLI','PUB-IS') AND substr(code,1,6) IN (SELECT code FROM international_hs WHERE lower(description) LIKE ?)))"
            )
            args.extend(["%" + word + "%"] * 2)
    else:
        return [], 0
    predicate = " AND ".join(where)
    total = db.execute("SELECT count(DISTINCT code) FROM tariffs WHERE " + predicate, args).fetchone()[0]
    rows = db.execute(
        "WITH selected AS (SELECT *, row_number() OVER (PARTITION BY code ORDER BY (feed LIKE 'SIGNED-%') DESC, (feed='GB-NOMENCLATURE'), (feed='JP-TARIFF') DESC, (feed='PUB-' || ?) DESC, feed) pos FROM tariffs WHERE "
        + predicate
        + ") SELECT feed,country,code,description,published,hash FROM selected WHERE pos=1 ORDER BY code LIMIT ? OFFSET ?",
        [destination, *args, limit, offset],
    )
    results = []
    for row in rows:
        item = dict(row)
        if item["country"] == "@":
            from .publications import EDITIONS, REGISTRY

            source = REGISTRY[EDITIONS[item["feed"][4:]][0]]
            item.update(
                country=destination,
                source=source["url"],
                scope=source["scope"],
                publicationNote=source["note"],
            )
            if item["feed"] in ("PUB-KR", "PUB-NC", "PUB-CHLI", "PUB-IS"):
                from .international import URL

                heading = db.execute(
                    "SELECT description FROM international_hs WHERE code=?", (item["code"][:6],)
                ).fetchone()
                if heading:
                    item["internationalHs6"] = {
                        "code": item["code"][:6],
                        "description": heading[0],
                        "source": URL,
                    }
        results.append(item)
    return results, total


def catalog_work(db, f, asof, now):
    feeds = {r["id"]: dict(r) for r in db.execute("SELECT * FROM feeds ORDER BY id")}
    variants, classifications, rates = {}, [], []
    scopes = {(line["sku"], o["destination"]) for o in f["order"].values() for line in o["lines"]}
    scopes.update((p["id"], dest) for p in f["product"].values() for dest in p["codes"])
    for key in sorted(scopes):
        p = f["product"].get(key[0])
        hint = p["codes"].get(key[1], "") if p else ""
        rows, total = search(db, key[1], hint, p["description"] if p else "", 25)
        variants[key] = (rows, total)
        classifications.append(
            {
                "sku": key[0],
                "country": key[1],
                "candidates": [{"code": r["code"], "description": r["description"]} for r in rows],
                "count": total,
                "status": "review_candidates" if total else "expert_review_required",
            }
        )
        for r in rows:
            rates.append(
                {
                    "sku": key[0],
                    "country": key[1],
                    "code": r["code"],
                    "published": json.loads(r["published"]),
                    "feed": r["feed"],
                    "lineDigest": r["hash"],
                    "source": feeds[r["feed"]]["url"],
                    "status": "published_reference"
                    if freshness(feeds[r["feed"]], now, 12 if r["country"] in ("US", "JP", "CN") else 36)
                    else "refresh_required",
                }
            )
    quotes = []
    for o in f["order"].values():
        if o["state"] != "open":
            continue
        items, low, high = [], 0, 0
        for line in o["lines"]:
            p = f["product"].get(line["sku"])
            dest = o["destination"]
            found, total = variants[(line["sku"], dest)]
            hint = p["codes"].get(dest, "") if p else ""
            # Text-search results and individual GB publications cannot prove exhaustiveness for a six-digit prefix.
            exhaustive = bool(hint) and (
                (len(hint) > 6 and len(found) == 1 and found[0]["code"] == hint)
                or (dest == "US" and len(hint) == 6 and all(r["feed"] == "US-HTS" for r in found))
            )
            ref_rates = []
            complete = p is not None and exhaustive and 0 < total == len(found) and o["date"] >= asof
            for r in found:
                matched = [
                    v
                    for v in f["rate"].values()
                    if v["origin"] == (p or {}).get("origin")
                    and v["destination"] == dest
                    and v["code"] == r["code"]
                    and v["feed"] == r["feed"]
                    and v["lineDigest"] == r["hash"]
                    and v["from"] <= o["date"] <= v["through"]
                ]
                if (
                    (
                        r["feed"].startswith("SIGNED-")
                        and not all(
                            q["availableFrom"] <= o["date"] <= q["availableThrough"]
                            for q in json.loads(r["published"])
                        )
                    )
                    or r["feed"] == "GB-NOMENCLATURE"
                    or r["feed"].startswith("PUB-")
                    or len(matched) != 1
                    or not freshness(feeds.get(r["feed"]), now, 12 if r["country"] in ("US", "JP", "CN") else 36)
                ):
                    complete = False
                else:
                    review = matched[0]
                    observation = db.execute("SELECT * FROM observations WHERE country=?", (dest,)).fetchone()
                    policy_current = (
                        observation
                        and observation["hash"] == review["policyFingerprint"]
                        and observation["state"] in ("baseline", "changed", "unchanged")
                        and freshness(
                            {"error": None, "checked": observation["stamp"]},
                            now,
                            12 if dest in ("US", "JP", "CN") else 36,
                        )
                    )
                    changed = any(
                        v["country"] == dest
                        and r["code"].startswith(v["prefix"])
                        and review["reviewedOn"] <= v["date"] <= o["date"]
                        and v["id"] not in review.get("reviewedChanges", [])
                        for v in f["change"].values()
                    )
                    if not policy_current or changed or review["reviewedOn"] > asof:
                        complete = False
                    else:
                        ref_rates.append(review["basisPoints"])
            base = line["quantity"] * line["customsUnitMinor"]
            result = {"sku": line["sku"], "candidates": total, "rangeMinor": None}
            if complete and ref_rates:
                # Outward rounding keeps this a conservative base duty interval in minor units.
                lo, hi = base * min(ref_rates) // 10000, (base * max(ref_rates) + 9999) // 10000
                low, high = low + lo, high + hi
                result["rangeMinor"] = [lo, hi]
            items.append(result)
        quotes.append(
            {
                "order": o["id"],
                "currency": o["currency"],
                "lines": items,
                "indicativeBaseDutyMinor": [low, high]
                if all(x["rangeMinor"] is not None for x in items)
                else None,
                "scope": "ordinary_ad_valorem_base_duty_only",
                "collectible": False,
            }
        )
    return classifications, rates, quotes


def impact(db, f, asof):
    members = defaultdict(list)
    for feed, dest in db.execute("SELECT feed,country FROM publication_members ORDER BY country"):
        members[feed].append(dest)
    changes = [
        (dest, r["code"], r["stamp"][:10], r["feed"] + ":" + r["stamp"] + ":" + r["code"])
        for r in db.execute("SELECT * FROM changes ORDER BY stamp,feed,code")
        for dest in (
            members[r["feed"]]
            if r["country"] == "@"
            else sorted(EU)
            if r["country"] == "EU"
            else [r["country"]]
        )
    ]
    changes += [(r["country"], r["prefix"], r["date"], r["id"]) for r in f["change"].values()]
    output = []
    for dest, prefix, effective, change_id in changes:
        if effective > asof and not any(o["date"] >= effective for o in f["order"].values()):
            continue
        skus = {
            p["id"]
            for p in f["product"].values()
            if (not prefix and dest in p["codes"])
            or ((c := p["codes"].get(dest)) and (c.startswith(prefix) or prefix.startswith(c)))
        }
        if not prefix:
            skus.update(
                line["sku"] for o in f["order"].values() if o["destination"] == dest for line in o["lines"]
            )
        orders = [
            o["id"]
            for o in f["order"].values()
            if o["destination"] == dest
            and o["state"] == "open"
            and o["date"] >= effective
            and any(line["sku"] in skus for line in o["lines"])
        ]
        if skus:
            output.append(
                {
                    "change": change_id,
                    "country": dest,
                    "code": prefix,
                    "skus": sorted(skus),
                    "openOrders": sorted(orders),
                }
            )
    return output


def party_decision(f, party, list_digest, asof):
    decisions = {
        review.get("decision", "hold")
        for review in f["partyReview"].values()
        if review["party"] == party["id"]
        and review["listDigest"] == list_digest
        and review["nameDigest"] == digest(party)
        and review["from"] <= asof <= review["through"]
    }
    return next((decision for decision in ("blocked", "hold", "cleared") if decision in decisions), "unreviewed")


def screening(db, f, now):
    feed = db.execute("SELECT * FROM feeds WHERE id='US-CSL'").fetchone()
    if not freshness(feed, now):
        return [{"party": p["id"], "status": "current_list_required", "matches": []} for p in f["party"].values()]
    exact, blocks = defaultdict(list), defaultdict(list)
    for row in db.execute("SELECT * FROM names ORDER BY party,norm"):
        normalized = row["norm"]
        unordered = " ".join(sorted(normalized.split()))
        exact[unordered].append(row)
        blocks[unordered[:3]].append((unordered, row))
    results = []
    for p in f["party"].values():
        hits = {}
        for alias in (p["name"], *p.get("aliases", [])):
            name = " ".join(sorted(norm(alias).split()))
            for row in exact.get(name, []):
                hits[(row["party"], row["program"])] = dict(
                    id=row["party"], name=row["name"], source=row["program"], match="normalized"
                )
            if len(name) < 6:
                continue
            for n, row in blocks.get(name[:3], []):
                if abs(len(n) - len(name)) <= 3 and SequenceMatcher(None, name, n).ratio() >= 0.91:
                    hits.setdefault(
                        (row["party"], row["program"]),
                        dict(id=row["party"], name=row["name"], source=row["program"], match="similar"),
                    )
        results.append(
            {
                "party": p["id"],
                "status": "review_match" if hits else "no_match_on_checked_list",
                "list": "US-CSL",
                "listDigest": feed["hash"],
                "reviewDecision": party_decision(f, p, feed["hash"], business_day(now)),
                "checked": feed["checked"],
                "count": len(hits),
                "matches": list(hits.values())[:50],
            }
        )
    return results
