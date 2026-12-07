"""Official links, last observation and failed requests for each destination."""

from urllib.parse import urlsplit
from .store import country, sha


def safe_url(value):
    if not isinstance(value, str) or len(value) > 3000:
        return False
    url = urlsplit(value)
    return url.scheme == "https" and bool(url.hostname) and not url.username and not url.password


def save_observed_documents(db, dest, row):
    state = row["result"]
    docs = row.get("partialDocuments", []) if state == "incomplete" else row.get("documents", [])
    stored = {}
    for doc in docs:
        if safe_url(doc.get("url")):
            stored[(doc["url"], doc["kind"])] = (sha(doc["sha256"]), "observed")
    for failure in row.get("failures", []):
        if safe_url(failure.get("url")):
            stored[(failure["url"], "unavailable")] = (None, str(failure.get("reason", "unavailable"))[:150])
    db.execute("DELETE FROM observed_documents WHERE country=?", (dest,))
    db.executemany(
        "INSERT INTO observed_documents VALUES(?,?,?,?,?,?)",
        [(dest, url, kind, h, status, row["attemptedAt"]) for (url, kind), (h, status) in stored.items()],
    )


def source_directory(db, dest):
    from .publications import REGISTRY

    country(dest)
    registered = {s["url"]: s for s in REGISTRY.values() if dest in s["countries"]}
    observed = []
    seen = set()
    for r in db.execute(
        "SELECT url,kind,hash,status,stamp FROM observed_documents WHERE country=? ORDER BY url,kind", (dest,)
    ):
        source = registered.get(r["url"], {})
        observed.append({**dict(r), "authority": source.get("authority"), "note": source.get("note")})
        seen.add(r["url"])
    for url, source in registered.items():
        if url not in seen and safe_url(url):
            observed.append(
                {
                    "url": url,
                    "authority": source["authority"],
                    "note": source["note"],
                    "kind": source.get("role", source["scope"]),
                    "status": "registered_link",
                    "stamp": None,
                    "hash": None,
                }
            )
    return {"country": dest, "publications": observed}
