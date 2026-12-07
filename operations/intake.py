"""Stage a minimized Shopify Admin snapshot for a merchant, apart from live filing."""

from datetime import datetime, timezone
import json
import re
from .commerce import active_offer
from .store import canonical, country, currency, digest, facts, require, transaction


def assemble_pages(pages):
    require(isinstance(pages, list) and bool(pages), "empty Shopify export")
    cursor, ids, all_lines, first = None, set(), [], None
    for index, page in enumerate(pages):
        require("after" in page and page["after"] == cursor, "noncontiguous Shopify export")
        data = page["data"]
        order = data["order"]
        base = {k: v for k, v in order.items() if k != "lineItems"}
        identity = {"shop": data["shop"], "order": base}
        if first is None:
            first = identity
        require(first == identity, "order changed across Shopify pages")
        conn = order["lineItems"]
        for line in conn["nodes"]:
            key = line["id"]
            require(isinstance(key, str) and key and key not in ids, "duplicate Shopify order line")
            ids.add(key)
            all_lines.append(line)
        info = conn["pageInfo"]
        more = index + 1 < len(pages)
        require(info["hasNextPage"] is more, "truncated or extra Shopify export page")
        cursor = info["endCursor"]
        if more:
            require(isinstance(cursor, str) and cursor, "missing Shopify page cursor")
    return {
        "shop": first["shop"],
        "order": {**first["order"], "lineItems": {"nodes": all_lines, "pageInfo": {"hasNextPage": False}}},
    }


def shopify_snapshot(db, payload, expected_shop):
    if "pages" in payload:
        payload = assemble_pages(payload["pages"])
    elif "data" in payload:
        payload = payload["data"]
    shop, order = payload["shop"], payload["order"]
    require(
        re.fullmatch(r"[a-z0-9-]+\.myshopify\.com", expected_shop)
        and shop["myshopifyDomain"] == expected_shop,
        "Shopify shop binding mismatch",
    )
    test, dev = order["test"], shop["plan"]["partnerDevelopment"]
    require(type(test) is bool and type(dev) is bool, "missing Shopify test indicators")
    require(str(order["legacyResourceId"]).isdigit(), "invalid Shopify order reference")
    currency_code = currency(order["currencyCode"])
    when = datetime.fromisoformat(order["updatedAt"].replace("Z", "+00:00"))
    require(when.tzinfo is not None, "timestamp requires timezone")
    stamp = when.astimezone(timezone.utc).isoformat(timespec="microseconds")
    order_key = digest([expected_shop, str(order["legacyResourceId"])])
    lines = order["lineItems"]
    require(lines["pageInfo"]["hasNextPage"] is False, "export all order lines before staging")
    dest = (order.get("shippingAddress") or {}).get("countryCodeV2")
    if dest:
        country(dest)
    issues = set() if dest else {"destination"}
    active = []
    f = facts(db)
    for line in lines["nodes"]:
        quantity = line["currentQuantity"]
        require(type(quantity) is int and quantity >= 0, "invalid current quantity")
        if not quantity:
            continue
        sku = line.get("sku")
        item = (line.get("variant") or {}).get("inventoryItem") or {}
        origin, hs = item.get("countryCodeOfOrigin"), item.get("harmonizedSystemCode")
        if not sku:
            issues.add("sku")
        if not origin:
            issues.add("merchandise_origin")
        if not hs:
            issues.add("hs_classification")
        product = f["product"].get(sku)
        if not product or not product["codes"].get(dest):
            issues.add("reviewed_destination_code")
        if not dest or not sku:
            issues.update(("dispatch_country", "customs_valuation"))
        else:
            try:
                active_offer(f, sku, dest, currency_code, when.date().isoformat())
            except ValueError:
                issues.update(("dispatch_country", "customs_valuation"))
        active.append([sku, quantity, origin, hs])
    if not active:
        issues.add("no_active_lines")
    status = "cancelled" if order.get("cancelledAt") else "review_required" if issues else "ready_for_review"
    result = {
        "channel": "shopify",
        "mode": "test" if (dev or test) else "live",
        "destination": dest,
        "activeLines": len(active),
        "status": status,
        "missing": sorted(issues),
    }
    fingerprint = digest([active, dest, currency_code, dev, test, order.get("cancelledAt")])
    with transaction(db):
        db.execute("INSERT OR IGNORE INTO channel_bindings VALUES('shopify',?)", (expected_shop,))
        require(
            db.execute("SELECT tenant FROM channel_bindings WHERE channel='shopify'").fetchone()[0]
            == expected_shop,
            "database belongs to another Shopify store",
        )
        prior = db.execute(
            "SELECT stamp,source_hash,body FROM channel_intakes WHERE channel='shopify' AND id=?",
            (order_key,),
        ).fetchone()
        if prior and prior["stamp"] > stamp:
            return {**json.loads(prior["body"]), "ingest": "older_ignored"}
        if prior and prior["stamp"] == stamp:
            require(prior["source_hash"] == fingerprint, "conflicting order snapshot")
            if prior["body"] == canonical(result):
                return {**result, "ingest": "duplicate"}
        db.execute(
            "INSERT OR REPLACE INTO channel_intakes VALUES('shopify',?,?,?,?)",
            (order_key, stamp, fingerprint, canonical(result)),
        )
    return {**result, "ingest": "staged"}
