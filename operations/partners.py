"""Idempotent handoff to an operator's contracted provider. No delivery is triggered by a review cycle."""

import hmac
import json
from datetime import datetime, timezone
from hashlib import sha256
from urllib.parse import urlsplit
from urllib.request import Request, build_opener
from .catalog import party_decision
from .feeds import NoRedirect, freshness
from .store import (
    business_day,
    canonical,
    code,
    country,
    digest,
    evidence_record,
    facts,
    require,
    schema,
    text,
    token,
    transaction,
)


def filing_products(order, catalog):
    rows = []
    for line in order["lines"] if order else []:
        product = catalog.get(line["sku"])
        if product:
            rows.append(
                {
                    "sku": product["id"],
                    "origin": product["origin"],
                    "description": product["description"],
                    "codeHint": product["codes"].get(order["destination"]),
                }
            )
    return rows


def filings(f, asof, kind):
    output = []
    for v in f["filing"].values():
        if v["type"] != kind:
            continue
        order = f["order"].get(v["order"])
        documents = [f["document"].get(i) for i in v["documentIds"]]
        products = filing_products(order, f["product"])
        ready = bool(
            order
            and order["state"] == "open"
            and all(documents)
            and len(products) == len(order["lines"])
            and v["from"] <= asof <= v["through"]
            and v["from"] <= order["date"] <= v["through"]
        )
        packet = {
            "type": kind,
            "order": order,
            "authority": v["authority"],
            "declarantRef": v["declarantRef"],
            "payloadRef": v["payloadRef"],
            "documents": documents,
            "products": products,
        }
        if "transport" in v:
            packet["transport"] = v["transport"]
            ready = ready and asof <= v["transport"]["arrivalDate"] <= v["through"]
        # The operator reviews this exact version of the order and attachments.
        scope_hash = digest(packet)
        ready = ready and v["evidence"]["sha256"] == scope_hash
        output.append(
            {
                "id": v["id"],
                "scopeDigest": scope_hash,
                "status": "ready_for_handoff" if ready else "review_required",
                "packet": packet if ready else None,
                "review": v["evidence"],
            }
        )
    return output


def packet_for(report, kind, subject, mode):
    require(mode in ("test", "live"), "invalid partner mode")
    require(mode != "live" or report["merchant"] != "example-operations", "demo workspace is test-only")
    stages = {r["id"]: r["result"] for r in report["stages"]}
    if kind in ("customs", "security"):
        row = next((r for r in stages[kind] if r["id"] == subject), None)
        require(row and row["status"] == "ready_for_handoff", "reviewed filing packet required")
        if mode == "live":
            order_id = row["packet"]["order"]["id"]
            require(not order_id.startswith("shopify:test:"), "test order is test-only")
            require(
                not any(h["id"] == order_id for h in report["sourceHolds"]), "official source hold on order"
            )
        body = {"packet": row["packet"], "review": row["review"]}
    elif kind == "vat":
        lines = [v for v in stages["vat"]["rows"] if v["period"] == subject]
        require(
            lines and not stages["vat"]["exceptions"] and subject < report["asOf"][:7],
            "completed VAT period and reviewed entries required",
        )
        body = {"scheme": "IOSS", "period": subject, "lines": lines}
    elif kind == "drawback":
        body = next((r for r in stages["drawback"]["workpapers"] if r["id"] == subject), None)
        require(body, "claim workpaper required")
    elif kind == "supplier":
        bom_id, sep, supplier = subject.partition("/")
        require(sep and token(supplier), "supply BOM/SUPPLIER for the intended recipient")
        bom = next((r for r in stages["origin"] if r["bom"] == bom_id), None)
        requested = [r for r in (bom or {}).get("supplierRequests", []) if r["supplier"] == supplier]
        require(requested, "supplier evidence request required")
        body = {"bom": bom_id, "supplier": supplier, "requests": requested}
    elif kind == "expert":
        rows = [r for r in stages["classification"] if r["sku"] == subject]
        require(rows, "unknown classification case")
        body = {"sku": subject, "classifications": rows}
    elif kind == "registration":
        case = next((r for r in stages["vat"]["registrationCases"] if r["id"] == subject), None)
        require(case, "registration application required")
        body = case
    else:
        raise ValueError("unsupported partner service")
    packet = {
        "protocol": "veygrit-partner-v1",
        "merchant": report["merchant"],
        "mode": mode,
        "kind": kind,
        "subject": subject,
        "body": body,
    }
    return packet


def queue(db, report, kind, subject, mode):
    packet = packet_for(report, kind, subject, mode)
    key = digest(packet)
    with transaction(db):
        prev = db.execute(
            "SELECT id FROM deliveries WHERE kind=? AND subject=? AND mode=? AND status IN ('sending','uncertain','received','accepted') AND id!=?",
            (kind, subject, mode, key),
        ).fetchone()
        require(not prev, "reconcile prior delivery before amending")
        db.execute(
            "INSERT OR IGNORE INTO deliveries VALUES(?,?,?,?,?,?,NULL)",
            (key, kind, subject, canonical(packet), mode, "queued"),
        )
    return key


def accept_receipt(db, receipt):
    require(
        isinstance(receipt, dict)
        and {"id", "delivery", "mode", "status", "reference"}
        <= set(receipt)
        <= {"id", "delivery", "mode", "status", "reference", "result"},
        "invalid receipt",
    )
    token(receipt["id"])
    token(receipt["reference"])
    require(receipt["status"] in ("received", "accepted", "rejected", "not_received"), "invalid partner status")
    with transaction(db):
        row = db.execute("SELECT * FROM deliveries WHERE id=?", (receipt["delivery"],)).fetchone()
        require(row and row["mode"] == receipt["mode"], "delivery scope mismatch")
        if "result" in receipt:
            require(receipt["status"] == "accepted", "result requires acceptance")
            result = receipt["result"]
            if row["kind"] == "expert":
                schema(result, {"destination": country, "code": code, "reason": text, "evidence": evidence_record})
                require(
                    result["destination"]
                    in {r["country"] for r in json.loads(row["payload"])["body"]["classifications"]},
                    "expert result country mismatch",
                )
            elif row["kind"] == "registration":
                schema(result, {"registrationRef": token, "evidence": evidence_record})
            elif row["kind"] in ("customs", "security", "vat", "drawback"):
                schema(result, {"authorityReference": token, "evidence": evidence_record})
            elif row["kind"] == "supplier":
                schema(result, {"certificateRef": token, "evidence": evidence_record})
        existing = db.execute("SELECT body FROM receipts WHERE id=?", (receipt["id"],)).fetchone()
        if existing:
            require(existing[0] == canonical(receipt), "conflicting receipt")
            return row["status"]
        require(row["status"] in ("sending", "uncertain", "received"), "unexpected or terminal delivery")
        if receipt["status"] == "not_received":
            require(row["status"] in ("sending", "uncertain"), "partner already acknowledged receipt")
        next_status = "queued" if receipt["status"] == "not_received" else receipt["status"]
        db.execute(
            "INSERT INTO receipts VALUES(?,?,?,?)",
            (receipt["id"], row["id"], receipt["status"], canonical(receipt)),
        )
        db.execute(
            "UPDATE deliveries SET status=?,receipt=? WHERE id=?", (next_status, receipt["reference"], row["id"])
        )
    return next_status


def verify_signature(raw, signature, secret):
    require(
        isinstance(secret, str)
        and len(secret) >= 24
        and isinstance(signature, str)
        and hmac.compare_digest(hmac.new(secret.encode(), raw, sha256).hexdigest(), signature),
        "invalid partner signature",
    )


def live_filing_checks(db, packet, now):
    filing = packet["body"]["packet"]
    order = filing["order"]
    require(order.get("dateBasis") != "order_date_assumption", "review the expected import date before filing")
    jurisdictions = {order["origin"], order["destination"], *(p["origin"] for p in filing["products"])}
    if "transport" in filing:
        jurisdictions.add(filing["transport"]["entryCountry"])
    for c in jurisdictions:
        row = db.execute("SELECT * FROM observations WHERE country=?", (c,)).fetchone()
        require(
            row
            and row["hash"]
            and row["state"] in ("baseline", "changed", "unchanged")
            and freshness({"error": None, "checked": row["stamp"]}, now, 12 if c in ("US", "JP", "CN") else 36),
            "current route observations required",
        )
    f = facts(db)
    listed = db.execute("SELECT * FROM feeds WHERE id='US-CSL'").fetchone()
    require(order.get("parties") and freshness(listed, now), "current transaction-party review required")
    for party_id in order["parties"]:
        party = f["party"].get(party_id)
        require(
            party and party_decision(f, party, listed["hash"], business_day(now)) == "cleared",
            "current review of the exact party and screening list required",
        )


def send(db, key, endpoint, secret, mode, transport=None, now=None):
    from .cycle import run

    now = now or datetime.now(timezone.utc)
    parts = urlsplit(endpoint)
    require(
        parts.scheme == "https"
        and parts.hostname
        and not parts.username
        and not parts.password
        and not parts.fragment
        and not parts.query,
        "partner endpoint must be a configured HTTPS path",
    )
    require(isinstance(secret, str) and len(secret) >= 24, "partner secret missing")
    with transaction(db):
        row = db.execute("SELECT * FROM deliveries WHERE id=?", (key,)).fetchone()
        require(row and row["mode"] == mode, "delivery mode mismatch")
        if row["status"] != "queued":
            return row["status"]
        report = run(db, now=now)
        current = packet_for(report, row["kind"], row["subject"], mode)
        require(digest(current) == key, "delivery data or review changed")
        if mode == "live" and row["kind"] in ("customs", "security"):
            live_filing_checks(db, current, now)
        other = db.execute(
            "SELECT id FROM deliveries WHERE kind=? AND subject=? AND mode=? AND id!=? AND status IN ('sending','uncertain','received','accepted')",
            (row["kind"], row["subject"], mode, key),
        ).fetchone()
        require(not other, "earlier delivery requires reconciliation")
        db.execute("UPDATE deliveries SET status='sending' WHERE id=?", (key,))
    raw = canonical({"id": key, "packet": json.loads(row["payload"])}).encode()
    headers = {
        "Content-Type": "application/json",
        "Idempotency-Key": key,
        "X-Veygrit-Signature": hmac.new(secret.encode(), raw, sha256).hexdigest(),
    }
    try:
        if transport is None:
            with build_opener(NoRedirect()).open(
                Request(endpoint, data=raw, headers=headers, method="POST"), timeout=20
            ) as response:
                reply, signature = response.read(65537), response.headers.get("X-Veygrit-Signature")
        else:
            reply, signature = transport(endpoint, raw, headers)
        require(len(reply) <= 65536, "oversized partner receipt")
        verify_signature(reply, signature, secret)
        receipt = json.loads(reply)
        require(receipt["delivery"] == key, "wrong delivery receipt")
        return accept_receipt(db, receipt)
    except Exception:
        # Transport timeouts are ambiguous. Reconcile a signed receipt before considering a retry.
        with transaction(db):
            db.execute("UPDATE deliveries SET status='uncertain' WHERE id=? AND status='sending'", (key,))
        raise


def signed_receipt(db, raw, signature):
    require(len(raw) <= 65536, "oversized receipt")
    receipt = json.loads(raw)
    row = db.execute("SELECT mode,kind FROM deliveries WHERE id=?", (receipt["delivery"],)).fetchone()
    require(row, "unknown delivery")
    import os

    prefix = "VEYGRIT_PARTNER_" + row["mode"].upper() + "_" + row["kind"].upper()
    verify_signature(raw, signature, os.environ.get(prefix + "_SECRET", ""))
    return accept_receipt(db, receipt)
