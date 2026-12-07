"""Persistent order holds and a merchant inbox driven by official observations."""

from .feeds import freshness
from .store import canonical, digest, evidence_record, require, sha, token, transaction


def update_holds(db, orders, now):
    for order in orders:
        key, dest = order["id"], order["destination"]
        old = db.execute("SELECT * FROM order_source_state WHERE id=?", (key,)).fetchone()
        if order["state"] != "open":
            if old:
                db.execute("DELETE FROM order_source_state WHERE id=?", (key,))
            continue
        row = db.execute("SELECT * FROM observations WHERE country=?", (dest,)).fetchone()
        registered = old["accepted"] if old and old["country"] == dest else None
        h = row["hash"] if row else None
        fresh = (
            row
            and row["state"] in ("baseline", "changed", "unchanged")
            and freshness(
                {"checked": row["stamp"], "error": None}, now, 12 if dest in ("US", "CN", "JP") else 36
            )
        )
        if not fresh or not h:
            status = "source_unavailable"
        elif registered == h:
            status = "active"
        elif db.execute(
            "SELECT 1 FROM source_reviews WHERE id=? AND country=? AND hash=?", (key, dest, h)
        ).fetchone():
            status, registered = "active", h
        elif registered or row["state"] == "changed" or (old and old["status"] == "source_changed"):
            status, registered = "source_changed", registered or "review_required"
        else:
            status, registered = "active", h
        old_status = old["status"] if old else None
        # Increment per-order revision so hold, recovery and the same hold again all
        # produce distinct notifications. A repeated identical observation is silent.
        revision = old["revision"] if old else 0
        changed = old_status != status or (status == "source_changed" and old and old["observed"] != h)
        if changed and (old or status != "active"):
            event = "recovered" if status == "active" else status
            revision += 1
            body = {"order": key, "country": dest, "event": event, "fingerprint": h}
            db.execute(
                "INSERT OR IGNORE INTO source_notices VALUES(?,?,?,?,NULL)",
                (
                    digest([body, revision, old["generation"] if old else order["revision"]]),
                    key,
                    now.isoformat(),
                    canonical(body),
                ),
            )
        db.execute(
            "INSERT OR REPLACE INTO order_source_state VALUES(?,?,?,?,?,?,?)",
            (key, dest, registered, h, status, revision, old["generation"] if old else order["revision"]),
        )


def review_source(db, order, fingerprint, evidence):
    token(order)
    sha(fingerprint)
    evidence_record(evidence)
    with transaction(db):
        row = db.execute("SELECT * FROM order_source_state WHERE id=?", (order,)).fetchone()
        require(
            row and row["status"] == "source_changed" and row["observed"] == fingerprint,
            "current held order fingerprint required",
        )
        db.execute(
            "INSERT OR IGNORE INTO source_reviews VALUES(?,?,?,?)",
            (order, row["country"], fingerprint, canonical(evidence)),
        )
    return {"order": order, "reviewedFingerprint": fingerprint}


def acknowledge(db, notice, stamp):
    with transaction(db):
        require(db.execute("SELECT 1 FROM source_notices WHERE id=?", (notice,)).fetchone(), "unknown notice")
        db.execute(
            "UPDATE source_notices SET acknowledged=COALESCE(acknowledged,?) WHERE id=?", (stamp, notice)
        )
    return {"notice": notice, "status": "acknowledged"}
