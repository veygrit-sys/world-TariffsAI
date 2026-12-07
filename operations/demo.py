"""An isolated synthetic merchant for the workbench. Never makes an outbound request."""

from datetime import datetime
from .feeds import install_lines, install_screening
from .partners import filing_products
from .store import connect, digest, import_facts

DATE = "2026-12-07"
NOW = datetime.fromisoformat(DATE + "T03:00:00+00:00")
MERCHANT = "example-operations"


def fixture():
    proof = {"ref": "example-only", "sha256": digest("synthetic evidence")}
    span = {"from": "2026-01-01", "through": "2026-12-31"}

    def rec(kind, id, **fields):
        return {"id": id, "kind": kind, "revision": 1, **fields}

    code = "9609109999"
    desc = "Sample pencil / demonstration statistical line"
    published = [{"general": "Example only"}]
    line_hash = digest([desc, published])
    records = [
        rec("product", "PENCIL", description="Graphite pencil", origin="JP", codes={"US": code}, variant="10001"),
        rec(
            "offer",
            "offer-1",
            sku="PENCIL",
            shipFrom="JP",
            destination="US",
            currency="USD",
            customsUnitMinor=200,
            evidence=proof,
            **span,
        ),
        rec(
            "order",
            "O-1",
            date=DATE,
            origin="JP",
            destination="US",
            currency="USD",
            state="open",
            lines=[{"sku": "PENCIL", "quantity": 10, "customsUnitMinor": 200}],
        ),
        rec(
            "rate",
            "example-rate",
            origin="JP",
            destination="US",
            code=code,
            basisPoints=500,
            feed="DEMO-US",
            lineDigest=line_hash,
            policyFingerprint=digest("demo-policy"),
            reviewedOn=DATE,
            reviewedChanges=["example-amendment"],
            evidence=proof,
            **span,
        ),
        rec("change", "example-amendment", country="US", prefix="9609", date=DATE, evidence=proof),
        rec("party", "SUPPLIER", name="Example Trading K.K.", aliases=["Example Trading"], country="JP"),
        rec(
            "registrationCase",
            "IOSS-APPLICATION",
            scheme="IOSS",
            country="DE",
            entityRef="example-entity",
            evidence=proof,
        ),
        rec("registration", "IOSS-1", scheme="IOSS", evidence=proof, **span),
        rec(
            "vat",
            "SALE-1",
            date="2026-11-20",
            registration="IOSS-1",
            country="DE",
            currency="EUR",
            rateBp=1000,
            netMinor=1000,
            taxMinor=100,
            type="sale",
            order="EU-SALE-1",
            evidence=proof,
        ),
        rec(
            "vat",
            "CREDIT-1",
            date="2026-12-03",
            registration="IOSS-1",
            country="DE",
            currency="EUR",
            rateBp=1000,
            netMinor=250,
            taxMinor=25,
            type="credit",
            order="EU-SALE-1",
            original="SALE-1",
            evidence=proof,
        ),
        rec(
            "document",
            "DOC-1",
            type="invoice",
            sha256=digest("synthetic document"),
            fields={"number": "EX-100", "currency": "USD", "total": "20.00"},
            pages=1,
            method="pdf_text",
        ),
        rec(
            "license",
            "LIC-1",
            origin="JP",
            destination="US",
            prefix="9609",
            currency="USD",
            maxUnits=100,
            maxMinor=100000,
            evidence=proof,
            **span,
        ),
        rec(
            "usage",
            "USE-1",
            license="LIC-1",
            order="O-1",
            sku="PENCIL",
            date=DATE,
            units=10,
            valueMinor=2000,
            evidence=proof,
        ),
        rec(
            "originRule",
            "RULE-1",
            agreement="EXAMPLE",
            exporter="JP",
            destination="US",
            prefix="9609",
            method="RVC_BUILD_DOWN",
            thresholdBp=5000,
            evidence=proof,
            **span,
        ),
        rec(
            "bom",
            "BOM-1",
            sku="PENCIL",
            rule="RULE-1",
            currency="USD",
            valueMinor=200,
            parts=[{"part": "CORE", "supplier": "SUPPLIER", "hs6": "380110", "valueMinor": 30}],
        ),
        rec(
            "attestation",
            "CERT-1",
            agreement="EXAMPLE",
            part="CORE",
            supplier="SUPPLIER",
            originating=False,
            evidence=proof,
            **span,
        ),
        rec(
            "lot",
            "LOT-1",
            sku="PENCIL",
            warehouse="WH-1",
            country="US",
            date="2026-11-01",
            units=40,
            currency="USD",
            paidDutyMinor=400,
            evidence=proof,
        ),
        rec("movement", "OUT-1", lot="LOT-1", date="2026-11-20", units=10, type="reexport", evidence=proof),
        rec("claimRule", "CLAIM-RULE", country="US", eligibleBp=9000, evidence=proof, **span),
        rec("claim", "CLAIM-1", movement="OUT-1", rule="CLAIM-RULE", date=DATE, evidence=proof),
        rec(
            "trade",
            "TRADE-1",
            source="Merchant test data",
            period="2026-11-01",
            reporter="JP",
            partner="US",
            hs="960910",
            direction="export",
            currency="USD",
            valueMinor=2000,
            buyer="BUYER-1",
            supplier="SUPPLIER",
            evidence=proof,
        ),
    ]
    for k in ("customs", "security"):
        order = next(x for x in records if x["kind"] == "order")
        doc = next(x for x in records if x["kind"] == "document")
        extra = (
            {
                "transport": {
                    "mode": "air",
                    "carrierRef": "EXAMPLE-CARRIER",
                    "documentRef": "TEST-AWB",
                    "entryCountry": "US",
                    "arrivalDate": DATE,
                }
            }
            if k == "security"
            else {}
        )
        h = digest(
            {
                "type": k,
                "order": order,
                "authority": "EXAMPLE-BROKER",
                "declarantRef": "DEMO-DECLARANT",
                "payloadRef": "DEMO-DOCS",
                "documents": [doc],
                "products": filing_products(order, {p["id"]: p for p in records if p["kind"] == "product"}),
                **extra,
            }
        )
        records.append(
            rec(
                "filing",
                "F-" + k,
                type=k,
                order="O-1",
                documentIds=["DOC-1"],
                authority="EXAMPLE-BROKER",
                declarantRef="DEMO-DECLARANT",
                payloadRef="DEMO-DOCS",
                evidence={"ref": "example-review", "sha256": h},
                **extra,
                **span,
            )
        )
    return {"merchant": MERCHANT, "records": records}


def database():
    db = connect(":memory:", MERCHANT)
    manifest = fixture()
    import_facts(db, manifest)
    r = next(i for i in manifest["records"] if i["kind"] == "rate")
    stamp = NOW.isoformat()
    db.execute("INSERT INTO observations VALUES(?,?,?,?)", ("US", stamp, digest("demo-policy"), "unchanged"))
    install_lines(
        db,
        r["feed"],
        "US",
        "https://example.invalid/illustration",
        digest("example-only"),
        [(r["code"], "Sample pencil / demonstration statistical line", [{"general": "Example only"}])],
        stamp,
    )
    install_screening(
        db,
        {"results": [{"source": "Example synthetic list", "name": "Example Trading", "id": "SAMPLE-ID"}]},
        "https://example.invalid/illustration",
        digest("example parties"),
        stamp,
    )
    return db


if __name__ == "__main__":
    import json

    print(json.dumps(fixture(), ensure_ascii=False, indent=2))
