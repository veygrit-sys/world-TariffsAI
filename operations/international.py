"""Independent HS 2022 classification reference published by UN Statistics."""

from hashlib import sha256
import json
import re
from .feeds import download, newer_publication_exists, set_feed
from .store import country, require, transaction, utc

URL = "https://comtradeapi.un.org/files/v1/app/reference/H6.json"
FEED = "UN-HS2022"


def refresh_hs(db):
    stamp = utc()
    raw = download(URL, 12 * 1024 * 1024)
    return install_hs(db, raw, stamp)


def install_hs(db, raw, stamp):
    data = json.loads(raw)
    require(
        data.get("classCode") == "H6" and data.get("className") == "HS2022" and data.get("more") is False,
        "unexpected or partial UN classification edition",
    )
    rows = []
    for rec in data["results"]:
        if rec["aggrlevel"] == 6:
            item = rec["id"]
            require(
                re.fullmatch(r"[0-9]{6}", item) and rec["text"].startswith(item + " - "), "invalid HS line"
            )
            rows.append((item, rec["text"][9:].strip()))
    codes = {r[0] for r in rows}
    require(
        len(rows) == len(codes) and len(codes) >= 5000 and {"010121", "960910"} <= codes,
        "incomplete UN edition",
    )
    h = sha256(raw).hexdigest()
    with transaction(db):
        if newer_publication_exists(db, FEED, stamp):
            return db.execute("SELECT count(*) FROM international_hs").fetchone()[0]
        prior = db.execute("SELECT hash FROM feeds WHERE id=?", (FEED,)).fetchone()
        if not prior or prior[0] != h:
            db.execute("DELETE FROM international_hs")
            db.executemany("INSERT INTO international_hs VALUES(?,?)", rows)
        set_feed(db, FEED, URL, h, stamp)
    return len(rows)


def search_hs(db, destination, hint, words, limit, offset):
    country(destination)
    require(1 <= limit <= 100 and 0 <= offset <= 100000, "invalid page")
    if hint:
        require(re.fullmatch(r"[0-9]{2,6}", hint), "enter two through six HS digits")
        where, args = "code LIKE ?", [hint + "%"]
    else:
        terms = re.findall(r"[^\W_]+", words.casefold())[:8]
        if not terms:
            return [], 0
        where = " AND ".join("lower(description) LIKE ?" for _ in terms)
        args = ["%" + term + "%" for term in terms]
    total = db.execute("SELECT count(*) FROM international_hs WHERE " + where, args).fetchone()[0]
    rows = db.execute(
        "SELECT code,description FROM international_hs WHERE " + where + " ORDER BY code LIMIT ? OFFSET ?",
        [*args, limit, offset],
    )
    return [{**dict(r), "feed": FEED, "scope": "international_hs6", "source": URL} for r in rows], total
