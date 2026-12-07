"""Store-authenticated order import and an indicative Shopify cart display."""

import base64
import hashlib
import hmac
import json
import re
from datetime import datetime, timezone
from urllib.parse import parse_qs, quote
from .catalog import catalog_work
from .feeds import download
from .store import amount, country, currency, day, digest, facts, require, token, transaction, write_fact


def active_offer(f, sku, dest, ccy, date):
    matching = [
        v
        for v in f["offer"].values()
        if (v["sku"], v["destination"], v["currency"]) == (sku, dest, ccy) and v["from"] <= date <= v["through"]
    ]
    require(len(matching) == 1, "current merchant customs valuation required")
    return matching[0]


def compose_order(f, order_id, dest, ccy, when, items, state):
    amounts = {}
    for sku, n in items:
        token(sku)
        amount(n, True)
        require(sku in f["product"], "merchant product required")
        amounts[sku] = amounts.get(sku, 0) + n
    require(bool(amounts), "empty order")
    offers = {sku: active_offer(f, sku, dest, ccy, when) for sku in amounts}
    origins = {offer["shipFrom"] for offer in offers.values()}
    require(len(origins) == 1, "separate orders by dispatch country")
    lines = [
        {"sku": sku, "quantity": n, "customsUnitMinor": offers[sku]["customsUnitMinor"]}
        for sku, n in amounts.items()
    ]
    return {
        "kind": "order",
        "id": token(order_id),
        "revision": 1,
        "origin": origins.pop(),
        "destination": country(dest),
        "currency": currency(ccy),
        "date": day(when),
        "dateBasis": "order_date_assumption",
        "lines": lines,
        "state": state,
    }


def record_channel(db, channel, event, order_id, version, raw_digest, build):
    token(event)
    parsed_time = datetime.fromisoformat(version.replace("Z", "+00:00"))
    require(parsed_time.tzinfo is not None, "channel timestamp requires a timezone")
    source_time = parsed_time.astimezone(timezone.utc).isoformat(timespec="microseconds")
    with transaction(db):
        old = db.execute("SELECT hash FROM channel_events WHERE channel=? AND id=?", (channel, event)).fetchone()
        if old:
            require(old[0] == raw_digest, "conflicting channel event")
            return "duplicate"
        latest = db.execute(
            "SELECT stamp,hash FROM channel_orders WHERE channel=? AND id=?", (channel, order_id)
        ).fetchone()
        if latest and source_time <= latest["stamp"]:
            if source_time == latest["stamp"]:
                require(latest["hash"] == raw_digest, "ambiguous channel revision")
            state = "older_or_duplicate"
        else:
            f = facts(db)
            order = build(f)
            order["revision"] = f["order"].get(order_id, {}).get("revision", 0) + 1
            write_fact(db, order)
            db.execute(
                "INSERT OR REPLACE INTO channel_orders VALUES(?,?,?,?)",
                (channel, order_id, source_time, raw_digest),
            )
            state = "imported"
        db.execute("INSERT INTO channel_events VALUES(?,?,?)", (channel, event, raw_digest))
    return state


def shopify_webhook(db, raw, headers, shop, secret):
    require(
        secret
        and re.fullmatch(r"[a-z0-9-]+\.myshopify\.com", shop)
        and headers.get("x-shopify-shop-domain") == shop,
        "unknown Shopify store",
    )
    sig = base64.b64encode(hmac.new(secret.encode(), raw, hashlib.sha256).digest()).decode()
    require(hmac.compare_digest(sig, headers.get("x-shopify-hmac-sha256", "")), "invalid Shopify signature")
    topic = headers.get("x-shopify-topic")
    require(topic in ("orders/create", "orders/updated", "orders/cancelled"), "unsupported Shopify topic")
    payload = json.loads(raw)
    order_id = ("shopify:test:" if payload.get("test") is True else "shopify:") + str(payload["id"])
    stamp = payload["updated_at"]
    dest = (payload.get("shipping_address") or {}).get("country_code")
    when = stamp[:10]
    state = (
        "cancelled"
        if payload.get("cancelled_at")
        else ("shipped" if payload.get("fulfillment_status") == "fulfilled" else "open")
    )

    def build(f):
        if state != "open" and order_id in f["order"]:
            return {**f["order"][order_id], "state": state}
        return compose_order(
            f,
            order_id,
            dest,
            payload["currency"],
            when,
            [
                (i["sku"], i.get("current_quantity", i["quantity"]))
                for i in payload["line_items"]
                if i.get("current_quantity", i["quantity"]) > 0
            ],
            state,
        )

    return record_channel(
        db,
        "shopify",
        headers.get("x-shopify-event-id") or headers.get("x-shopify-webhook-id"),
        order_id,
        stamp,
        hashlib.sha256(raw).hexdigest(),
        build,
    )


def shopify_cart(db, query, shop, secret, now=None):
    now = now or datetime.now(timezone.utc)
    parts = parse_qs(query, keep_blank_values=True, max_num_fields=20)
    signatures = parts.pop("signature", [])
    require(secret and len(signatures) == 1 and parts.get("shop") == [shop], "invalid Shopify proxy scope")
    msg = "".join(sorted(k + "=" + ",".join(v) for k, v in parts.items()))
    require(
        hmac.compare_digest(signatures[0], hmac.new(secret.encode(), msg.encode(), hashlib.sha256).hexdigest()),
        "invalid Shopify proxy signature",
    )
    for k in ("timestamp", "destination", "currency", "variants"):
        require(len(parts.get(k, [])) == 1, "invalid cart parameters")
    require(abs(now.timestamp() - int(parts["timestamp"][0])) <= 300, "expired Shopify proxy request")
    f = facts(db)
    variants = {}
    for p in f["product"].values():
        if "variant" in p:
            require(p["variant"] not in variants, "ambiguous merchant variant")
            variants[p["variant"]] = p["id"]
    items = []
    for pair in parts["variants"][0].split(","):
        require(len(items) < 100 and re.fullmatch(r"\d{1,20}:[1-9]\d{0,4}", pair), "invalid variant quantity")
        variant, count = pair.split(":")
        require(variant in variants, "unknown shop variant")
        items.append((variants[variant], int(count)))
    when = now.date().isoformat()
    order = compose_order(f, "cart-preview", parts["destination"][0], parts["currency"][0], when, items, "open")
    f["order"] = {order["id"]: order}
    _, _, quotes = catalog_work(db, f, when, now)
    return {k: quotes[0][k] for k in ("currency", "indicativeBaseDutyMinor", "scope", "collectible")}


def ebay_order(db, order_id, access_token, sandbox=False):
    token(order_id)
    require(access_token, "eBay OAuth token required")
    host = "api.sandbox.ebay.com" if sandbox else "api.ebay.com"
    raw = download(
        "https://" + host + "/sell/fulfillment/v1/order/" + quote(order_id, safe=""),
        4 * 1024 * 1024,
        {"Authorization": "Bearer " + access_token},
    )
    p = json.loads(raw)
    require(p.get("orderId") == order_id, "unexpected eBay order")
    dests = {
        i.get("shippingStep", {}).get("shipTo", {}).get("contactAddress", {}).get("countryCode")
        for i in p["fulfillmentStartInstructions"]
    }
    require(len(dests) == 1 and None not in dests, "single shipping jurisdiction required")
    channel = "ebay-test" if sandbox else "ebay"
    key = channel + ":" + order_id
    stamp = p["lastModifiedDate"]
    state = (
        "cancelled"
        if p.get("cancelStatus", {}).get("cancelState") == "CANCELED"
        else ("shipped" if p.get("orderFulfillmentStatus") == "FULFILLED" else "open")
    )

    def build(f):
        if state != "open" and key in f["order"]:
            return {**f["order"][key], "state": state}
        return compose_order(
            f,
            key,
            next(iter(dests)),
            p["pricingSummary"]["total"]["currency"],
            stamp[:10],
            [(i["sku"], i["quantity"]) for i in p["lineItems"]],
            state,
        )

    return record_channel(db, channel, digest([key, stamp]), key, stamp, digest(p), build)
