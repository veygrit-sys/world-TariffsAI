"""Merchant-scoped facts and publication state. Amounts are integer minor units."""

import hashlib
import json
import re
import sqlite3
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ID = re.compile(r"^[\w.:-]{1,120}$", re.ASCII)
CODE = re.compile(r"^\d{6}(?:\d{1,6})?$", re.ASCII)
CURRENCY = re.compile(r"^[A-Z]{3}$")
HASH = re.compile(r"^[a-f0-9]{64}$")
COUNTRY_NAMES = {
    x["code"]: x.get("nameJa") or x["name"]
    for name in ("countries", "supplemental-regions")
    for x in json.loads((ROOT / "data" / (name + ".json")).read_text())
    if x.get("inScope") and x["code"] != "KP"
}
COUNTRIES = set(COUNTRY_NAMES)
EU = set("AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split())
MAX = 10**15


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def utc():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def business_day(now):
    return now.astimezone(timezone(timedelta(hours=9))).date().isoformat()


def day(s):
    require(
        isinstance(s, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", s) and date.fromisoformat(s).isoformat() == s,
        "invalid date",
    )
    return s


def token(s):
    require(isinstance(s, str) and ID.fullmatch(s), "invalid identifier")
    return s


def country(s):
    require(s in COUNTRIES, "unsupported commercial jurisdiction")
    return s


def code(s):
    require(isinstance(s, str) and CODE.fullmatch(s), "invalid tariff code")
    return s


def amount(n, positive=False):
    require(type(n) is int and int(positive) <= n <= MAX, "invalid amount or quantity")
    return n


def text(s):
    require(isinstance(s, str) and 0 < len(s.strip()) <= 2000, "invalid text")
    return s


def currency(s):
    require(isinstance(s, str) and CURRENCY.fullmatch(s), "invalid currency")
    return s


def sha(s):
    require(isinstance(s, str) and HASH.fullmatch(s), "invalid SHA-256")
    return s


def choice(*values):
    return lambda x: require(x in values, "unsupported value")


def many(check):
    def apply(values):
        require(isinstance(values, list) and 0 < len(values) <= 5000, "invalid list")
        for value in values:
            check(value)

    return apply


def schema(obj, required, optional=None):
    optional = optional or {}
    require(
        isinstance(obj, dict) and set(required) <= obj.keys() <= required.keys() | optional.keys(),
        "missing or unexpected fields",
    )
    for k, v in obj.items():
        (required.get(k) or optional[k])(v)


def evidence_record(obj):
    schema(obj, {"ref": token, "sha256": sha})


def classification_map(obj):
    require(isinstance(obj, dict) and len(obj) <= 248, "invalid country classifications")
    for c, val in obj.items():
        country(c)
        code(val)


def unique_lines(lines):
    many(lambda x: schema(x, {"sku": token, "quantity": lambda v: amount(v, True), "customsUnitMinor": amount}))(
        lines
    )
    require(len({x["sku"] for x in lines}) == len(lines), "duplicate SKU in order")


def components(items):
    many(
        lambda x: schema(
            x, {"part": token, "supplier": token, "hs6": code, "valueMinor": lambda v: amount(v, True)}
        )
    )(items)
    require(len({x["part"] for x in items}) == len(items), "duplicate BOM part")


def exact_six(s):
    code(s)
    require(len(s) == 6, "HS6 required")


def prefix(s):
    require(isinstance(s, str) and re.fullmatch(r"\d{2,12}", s), "invalid tariff prefix")


def yesno(value):
    require(type(value) is bool, "boolean required")


def bp(value):
    amount(value)
    require(value <= 10000, "percentage outside 0 to 100")


def minute_date_range(obj):
    if "from" in obj:
        require(obj["from"] <= obj["through"], "reversed validity interval")


POS = lambda x: amount(x, True)
FIELDS = {
    "product": ({"description": text, "origin": country, "codes": classification_map}, {"variant": token}),
    "offer": (
        {
            "sku": token,
            "shipFrom": country,
            "destination": country,
            "currency": currency,
            "customsUnitMinor": amount,
            "from": day,
            "through": day,
            "evidence": evidence_record,
        },
        {},
    ),
    "registrationCase": (
        {"scheme": choice("IOSS"), "country": country, "entityRef": token, "evidence": evidence_record},
        {},
    ),
    "order": (
        {
            "date": day,
            "origin": country,
            "destination": country,
            "currency": currency,
            "state": choice("open", "shipped", "cancelled"),
            "lines": unique_lines,
        },
        {"parties": many(token), "dateBasis": choice("expected_import", "order_date_assumption")},
    ),
    "rate": (
        {
            "origin": country,
            "destination": country,
            "code": code,
            "from": day,
            "through": day,
            "basisPoints": amount,
            "feed": token,
            "lineDigest": sha,
            "policyFingerprint": sha,
            "reviewedOn": day,
            "evidence": evidence_record,
        },
        {"reviewedChanges": many(token)},
    ),
    "change": ({"country": country, "prefix": prefix, "date": day, "evidence": evidence_record}, {}),
    "party": ({"name": text}, {"aliases": many(text), "country": country}),
    "partyReview": (
        {
            "party": token,
            "listDigest": sha,
            "nameDigest": sha,
            "from": day,
            "through": day,
            "evidence": evidence_record,
        },
        {"decision": choice("cleared", "hold", "blocked")},
    ),
    "document": (
        {
            "type": choice("invoice", "bill_of_lading", "packing_list"),
            "sha256": sha,
            "fields": lambda x: schema(x, {}, {"number": text, "currency": currency, "total": text, "date": text}),
            "method": choice("pdf_text", "ocr"),
            "pages": POS,
        },
        {
            "lineCandidates": many(
                lambda x: schema(
                    x, {"description": text, "quantityText": text, "unitPriceText": text, "amountText": text}
                )
            )
        },
    ),
    "registration": ({"scheme": choice("IOSS"), "from": day, "through": day, "evidence": evidence_record}, {}),
    "vat": (
        {
            "date": day,
            "registration": token,
            "country": country,
            "currency": choice("EUR"),
            "rateBp": bp,
            "netMinor": amount,
            "taxMinor": amount,
            "type": choice("sale", "credit"),
            "order": token,
            "evidence": evidence_record,
        },
        {"original": token},
    ),
    "license": (
        {
            "origin": country,
            "destination": country,
            "prefix": prefix,
            "from": day,
            "through": day,
            "currency": currency,
            "maxUnits": POS,
            "maxMinor": amount,
            "evidence": evidence_record,
        },
        {},
    ),
    "usage": (
        {
            "license": token,
            "order": token,
            "sku": token,
            "date": day,
            "units": POS,
            "valueMinor": amount,
            "evidence": evidence_record,
        },
        {},
    ),
    "originRule": (
        {
            "agreement": token,
            "exporter": country,
            "destination": country,
            "prefix": prefix,
            "method": choice("RVC_BUILD_DOWN", "CHANGE_HEADING"),
            "thresholdBp": bp,
            "from": day,
            "through": day,
            "evidence": evidence_record,
        },
        {},
    ),
    "bom": ({"sku": token, "rule": token, "currency": currency, "valueMinor": POS, "parts": components}, {}),
    "attestation": (
        {
            "agreement": token,
            "part": token,
            "supplier": token,
            "from": day,
            "through": day,
            "originating": yesno,
            "evidence": evidence_record,
        },
        {},
    ),
    "lot": (
        {
            "sku": token,
            "warehouse": token,
            "country": country,
            "date": day,
            "units": POS,
            "currency": currency,
            "paidDutyMinor": amount,
            "evidence": evidence_record,
        },
        {},
    ),
    "movement": (
        {
            "lot": token,
            "date": day,
            "units": POS,
            "type": choice("domestic_release", "reexport"),
            "evidence": evidence_record,
        },
        {},
    ),
    "claimRule": (
        {"country": country, "from": day, "through": day, "eligibleBp": bp, "evidence": evidence_record},
        {},
    ),
    "claim": ({"movement": token, "rule": token, "date": day, "evidence": evidence_record}, {}),
    "filing": (
        {
            "order": token,
            "documentIds": many(token),
            "type": choice("customs", "security"),
            "authority": token,
            "declarantRef": token,
            "payloadRef": token,
            "from": day,
            "through": day,
            "evidence": evidence_record,
        },
        {
            "transport": lambda x: schema(
                x,
                {
                    "mode": choice("air", "sea", "rail", "road", "post"),
                    "carrierRef": token,
                    "documentRef": token,
                    "entryCountry": country,
                    "arrivalDate": day,
                },
            )
        },
    ),
    "trade": (
        {
            "source": text,
            "period": day,
            "reporter": country,
            "partner": country,
            "hs": code,
            "direction": choice("import", "export"),
            "currency": currency,
            "valueMinor": amount,
            "evidence": evidence_record,
        },
        {"buyer": token, "supplier": token},
    ),
}
IMMUTABLE = {"usage", "document", "vat", "movement", "claim", "lot", "trade", "change"}


def validate_fact(obj):
    require(isinstance(obj, dict) and obj.get("kind") in FIELDS, "unknown record kind")
    name = obj["kind"]
    req, opt = FIELDS[name]
    schema(obj, {"id": token, "kind": choice(name), "revision": POS, **req}, opt)
    minute_date_range(obj)
    if name == "vat":
        require(obj["country"] in EU and (obj["type"] == "credit") == ("original" in obj), "invalid IOSS entry")
    if name == "filing":
        require(len(set(obj["documentIds"])) == len(obj["documentIds"]), "duplicate document")
        require((obj["type"] == "security") == ("transport" in obj), "security filing transport details required")
        if obj["authority"] == "ICS2":
            require(
                obj["type"] == "security" and obj["transport"]["entryCountry"] in EU,
                "unsupported ICS2 entry territory",
            )


def connect(path, merchant):
    token(merchant)
    db = sqlite3.connect(path, timeout=20, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA busy_timeout=20000")
    db.execute("PRAGMA foreign_keys=ON")
    db.executescript("""
    CREATE TABLE IF NOT EXISTS channel_orders (channel TEXT,id TEXT,stamp TEXT,hash TEXT,PRIMARY KEY(channel,id));
    CREATE TABLE IF NOT EXISTS observed_documents(country TEXT,url TEXT,kind TEXT,hash TEXT,status TEXT,stamp TEXT,PRIMARY KEY(country,url,kind));
    CREATE TABLE IF NOT EXISTS observations (country TEXT PRIMARY KEY,stamp TEXT,hash TEXT,state TEXT);
    CREATE TABLE IF NOT EXISTS international_hs(code TEXT PRIMARY KEY,description TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS markets (scope TEXT PRIMARY KEY,body TEXT);
    CREATE TABLE IF NOT EXISTS owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), merchant TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS facts (kind TEXT,id TEXT,rev INTEGER,body TEXT,hash TEXT,PRIMARY KEY(kind,id,rev));
    CREATE INDEX IF NOT EXISTS facts_current ON facts(kind,id,rev DESC);
    CREATE TABLE IF NOT EXISTS publication_members(feed TEXT,country TEXT,stamp TEXT NOT NULL,PRIMARY KEY(feed,country));
    CREATE INDEX IF NOT EXISTS publication_country ON publication_members(country,feed);
    CREATE TABLE IF NOT EXISTS feeds (id TEXT PRIMARY KEY,url TEXT,checked TEXT,hash TEXT,error TEXT);
    CREATE TABLE IF NOT EXISTS tariffs (feed TEXT,country TEXT,code TEXT,description TEXT,published TEXT,hash TEXT,PRIMARY KEY(feed,code));
    CREATE INDEX IF NOT EXISTS code_lookup ON tariffs(country,code);
    CREATE TABLE IF NOT EXISTS changes (feed TEXT,code TEXT,country TEXT,stamp TEXT,old TEXT,new TEXT,PRIMARY KEY(feed,code,stamp));
    CREATE TABLE IF NOT EXISTS names (feed TEXT,party TEXT,name TEXT,norm TEXT,program TEXT,PRIMARY KEY(feed,party,norm));
    CREATE INDEX IF NOT EXISTS screen_name ON names(norm);
    CREATE TABLE IF NOT EXISTS cycles (hash TEXT PRIMARY KEY,date TEXT,created TEXT,report TEXT);
    CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY,kind TEXT,subject TEXT,payload TEXT,mode TEXT,status TEXT,receipt TEXT);
    CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY,delivery TEXT,status TEXT,body TEXT);
    CREATE TABLE IF NOT EXISTS channel_bindings(channel TEXT PRIMARY KEY,tenant TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS channel_intakes(channel TEXT,id TEXT,stamp TEXT,source_hash TEXT,body TEXT,PRIMARY KEY(channel,id));
    CREATE TABLE IF NOT EXISTS order_source_state(id TEXT PRIMARY KEY,country TEXT,accepted TEXT,observed TEXT,status TEXT,revision INTEGER,generation INTEGER);
    CREATE TABLE IF NOT EXISTS source_reviews(id TEXT,country TEXT,hash TEXT,evidence TEXT,PRIMARY KEY(id,country,hash));
    CREATE TABLE IF NOT EXISTS source_notices(id TEXT PRIMARY KEY,subject TEXT,created TEXT,body TEXT,acknowledged TEXT);
    CREATE TABLE IF NOT EXISTS channel_events (channel TEXT,id TEXT,hash TEXT,PRIMARY KEY(channel,id));
    CREATE TABLE IF NOT EXISTS workbench_imports (order_id TEXT,revision INTEGER,hash TEXT,PRIMARY KEY(order_id,revision));
    """)
    db.execute("INSERT OR IGNORE INTO owner VALUES(1,?)", (merchant,))
    if db.execute("SELECT merchant FROM owner").fetchone()[0] != merchant:
        db.close()
        raise ValueError("database belongs to a different merchant")
    return db


from contextlib import contextmanager


@contextmanager
def transaction(db):
    if db.in_transaction:
        yield
        return
    db.execute("BEGIN IMMEDIATE")
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise


def write_fact(db, obj):
    validate_fact(obj)
    key = obj["kind"], obj["id"]
    current = db.execute("SELECT max(rev) FROM facts WHERE kind=? AND id=?", key).fetchone()[0] or 0
    h = digest(obj)
    revision = obj["revision"]
    if revision <= current:
        prev = db.execute("SELECT hash FROM facts WHERE kind=? AND id=? AND rev=?", (*key, revision)).fetchone()
        require(prev and prev[0] == h, "conflicting record revision")
        return False
    require(revision == current + 1 and not (current and key[0] in IMMUTABLE), "record revision cannot be applied")
    db.execute("INSERT INTO facts VALUES(?,?,?,?,?)", (*key, revision, canonical(obj), h))
    return True


def import_facts(db, manifest):
    merchant = db.execute("SELECT merchant FROM owner").fetchone()[0]
    require(
        isinstance(manifest, dict)
        and set(manifest) == {"merchant", "records"}
        and manifest["merchant"] == merchant
        and isinstance(manifest["records"], list),
        "invalid merchant manifest",
    )
    with transaction(db):
        return sum(write_fact(db, obj) for obj in manifest["records"])


def import_workbench(db, manifest):
    require(
        manifest["merchant"] == db.execute("SELECT merchant FROM owner").fetchone()[0], "wrong workbench merchant"
    )
    products, order = manifest["records"][:-1], manifest["records"][-1]
    require(order["kind"] == "order" and all(p["kind"] == "product" for p in products), "invalid workbench order")
    identity, checksum = (order["id"], order["revision"]), digest(manifest)
    with transaction(db):
        previous = db.execute(
            "SELECT hash FROM workbench_imports WHERE order_id=? AND revision=?", identity
        ).fetchone()
        if previous:
            require(previous[0] == checksum, "conflicting workbench order revision")
            return 0
        updated = int(write_fact(db, order))
        for product in products:
            validate_fact(product)
            current = db.execute(
                "SELECT body FROM facts WHERE kind='product' AND id=? ORDER BY rev DESC LIMIT 1", (product["id"],)
            ).fetchone()
            if not current:
                updated += write_fact(db, {**product, "revision": 1})
                continue
            current = json.loads(current[0])
            require(
                all(current[k] == product[k] for k in ("origin", "description")),
                "review conflicting SKU origin or description",
            )
            codes = dict(current["codes"])
            for destination, hint in product["codes"].items():
                known = codes.get(destination, "")
                require(known.startswith(hint) or hint.startswith(known), "review conflicting SKU classification")
                codes[destination] = max((known, hint), key=len)
            if codes != current["codes"]:
                updated += write_fact(db, {**current, "codes": codes, "revision": current["revision"] + 1})
        db.execute("INSERT INTO workbench_imports VALUES(?,?,?)", (*identity, checksum))
        return updated


def facts(db):
    out = {k: {} for k in FIELDS}
    for row in db.execute(
        "SELECT f.body FROM facts f JOIN (SELECT kind,id,max(rev) rev FROM facts GROUP BY kind,id) c USING(kind,id,rev) ORDER BY kind,id"
    ):
        obj = json.loads(row[0])
        out[obj["kind"]][obj["id"]] = obj
    return out
