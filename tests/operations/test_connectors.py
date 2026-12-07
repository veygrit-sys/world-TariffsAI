import hashlib
import hmac
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from operations import demo
from operations.commerce import ebay_order
from operations.cycle import run
from operations.documents import extract
from operations.feeds import public_trade
from operations.partners import live_filing_checks, queue, send
from operations.store import canonical, digest, facts, import_workbench, transaction, write_fact


def invoice_pdf():
    text = b"BT /F 18 Tf 45 730 Td (Invoice No: SAMPLE-123) Tj 0 -34 Td (Date 2026-12-07) Tj 0 -34 Td (Total USD 20.00) Tj ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length " + str(len(text)).encode() + b" >>\nstream\n" + text + b"\nendstream",
    ]
    out = b"%PDF-1.4\n"
    offsets = [0]
    for i, obj in enumerate(objects, 1):
        offsets.append(len(out))
        out += str(i).encode() + b" 0 obj\n" + obj + b"\nendobj\n"
    start = len(out)
    out += b"xref\n0 6\n0000000000 65535 f \n" + b"".join(("%010d 00000 n \n" % v).encode() for v in offsets[1:])
    return out + b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + str(start).encode() + b"\n%%EOF"


class Connectors(unittest.TestCase):
    def setUp(self):
        self.db = demo.database()
        self.addCleanup(self.db.close)

    @unittest.skipUnless(
        all(shutil.which(t) for t in ("pdftotext", "pdfinfo", "pdftoppm", "tesseract")), "OCR tools unavailable"
    )
    def test_pdf_and_raster_invoice(self):
        with tempfile.TemporaryDirectory() as temp:
            pdf = Path(temp) / "invoice.pdf"
            pdf.write_bytes(invoice_pdf())
            prefix = str(Path(temp) / "invoice")
            subprocess.run(
                [
                    shutil.which("pdftoppm", path=os.defpath) or "pdftoppm",
                    "-r",
                    "200",
                    "-singlefile",
                    "-png",
                    str(pdf),
                    prefix,
                ],
                check=True,
                capture_output=True,
            )
            for file, method in [(pdf, "pdf_text"), (Path(prefix + ".png"), "ocr")]:
                output = extract(file, "DOC", "invoice")
                self.assertEqual(method, output["fact"]["method"])
                self.assertEqual("SAMPLE-123", output["fact"]["fields"]["number"])
                self.assertEqual("USD", output["fact"]["fields"]["currency"])
                self.assertEqual("20.00", output["fact"]["fields"]["total"])

    def test_ebay_fetch_separates_sandbox_and_production(self):
        sample = {
            "orderId": "test-1",
            "lastModifiedDate": demo.NOW.isoformat(),
            "orderFulfillmentStatus": "NOT_STARTED",
            "fulfillmentStartInstructions": [
                {"shippingStep": {"shipTo": {"contactAddress": {"countryCode": "US", "addressLine1": "omit"}}}}
            ],
            "pricingSummary": {"total": {"currency": "USD", "value": "4.00"}},
            "lineItems": [{"sku": "PENCIL", "quantity": 2}],
        }
        with patch("operations.commerce.download", return_value=canonical(sample).encode()) as download:
            self.assertEqual("imported", ebay_order(self.db, "test-1", "example", True))
            self.assertIn("api.sandbox.ebay.com", download.call_args.args[0])
            self.assertEqual("duplicate", ebay_order(self.db, "test-1", "example", True))
        self.assertNotIn("omit", canonical(facts(self.db)["order"]))

    def test_comtrade_validates_exact_query_scope(self):
        r = {
            "period": "2023",
            "reporterCode": 392,
            "partnerCode": 842,
            "partner2Code": 0,
            "cmdCode": "TOTAL",
            "flowCode": "X",
            "customsCode": "C00",
            "motCode": 0,
            "primaryValue": 125.3,
        }
        with patch("operations.feeds.download", return_value=canonical({"data": [r]}).encode()):
            self.assertEqual(125.3, public_trade("2023", "392", "842", "TOTAL", "X")["rows"][0]["primaryValue"])
            with self.assertRaises(ValueError):
                public_trade("2023", "392", "156", "TOTAL", "X")

    def test_live_partner_requires_party_review_and_current_route(self):
        self.db.execute("UPDATE owner SET merchant='test-operator'")
        key = queue(self.db, run(self.db, demo.DATE, demo.NOW), "customs", "F-customs", "live")
        with self.assertRaises(ValueError):
            send(
                self.db,
                key,
                "https://example.invalid",
                "long-test-provider-secret-1234",
                "live",
                lambda *a: self.fail("no live transmission"),
                demo.NOW,
            )
        self.assertEqual(
            "queued", self.db.execute("select status from deliveries where id=?", (key,)).fetchone()[0]
        )

    def test_signed_expert_answer_retains_classification_rationale(self):
        report = run(self.db, demo.DATE, demo.NOW)
        key = queue(self.db, report, "expert", "PENCIL", "test")
        secret = "long-test-provider-secret-1234"

        def provider(*_):
            data = canonical(
                {
                    "id": "review-1",
                    "delivery": key,
                    "mode": "test",
                    "status": "accepted",
                    "reference": "DESK-5",
                    "result": {
                        "destination": "US",
                        "code": "9609109999",
                        "reason": "Test article identified from the sample evidence.",
                        "evidence": {"ref": "R-1", "sha256": digest("example")},
                    },
                }
            ).encode()
            return data, hmac.new(secret.encode(), data, hashlib.sha256).hexdigest()

        self.assertEqual(
            "accepted", send(self.db, key, "https://example.invalid", secret, "test", provider, demo.NOW)
        )
        self.assertIn("DESK-5", canonical(run(self.db, demo.DATE, demo.NOW)["partnerResults"]))

    def test_live_clearance_excludes_hold_and_checks_entry_jurisdiction(self):
        f = facts(self.db)
        party = f["party"]["SUPPLIER"]
        report = run(self.db, demo.DATE, demo.NOW)
        filing = report["stages"][9]["result"][0]["packet"]
        filing["order"]["parties"] = [party["id"]]
        packet = {"body": {"packet": filing}}
        row = {
            "id": "desk",
            "kind": "partyReview",
            "revision": 1,
            "party": party["id"],
            "nameDigest": digest(party),
            "listDigest": self.db.execute("SELECT hash FROM feeds WHERE id='US-CSL'").fetchone()[0],
            "from": demo.DATE,
            "through": demo.DATE,
            "evidence": {"ref": "desk", "sha256": digest("decision")},
            "decision": "cleared",
        }
        with transaction(self.db):
            self.db.execute(
                "INSERT INTO observations VALUES('JP',?,?,?)", (demo.NOW.isoformat(), digest("JP"), "unchanged")
            )
            write_fact(self.db, row)
        live_filing_checks(self.db, packet, demo.NOW)
        filing["transport"]["entryCountry"] = "CA"
        with self.assertRaisesRegex(ValueError, "route observations"):
            live_filing_checks(self.db, packet, demo.NOW)
        filing["transport"]["entryCountry"] = "US"
        with transaction(self.db):
            write_fact(self.db, {**row, "id": "second-desk", "decision": "hold"})
        with self.assertRaisesRegex(ValueError, "current review"):
            live_filing_checks(self.db, packet, demo.NOW)

    def test_workbench_orders_share_national_sku_classifications(self):
        f = facts(self.db)
        product, order = f["product"]["PENCIL"], f["order"]["O-1"]

        def manifest(order_id, destination, hint):
            return {
                "merchant": demo.MERCHANT,
                "records": [
                    {**product, "codes": {destination: hint}},
                    {**order, "id": order_id, "destination": destination},
                ],
            }

        first = manifest("US-ORDER", "US", "960910")
        second = manifest("GB-ORDER", "GB", "9609101000")
        self.assertEqual(1, import_workbench(self.db, first))
        self.assertEqual(2, import_workbench(self.db, second))
        self.assertEqual(0, import_workbench(self.db, first))
        self.assertEqual({"GB": "9609101000", "US": "9609109999"}, facts(self.db)["product"]["PENCIL"]["codes"])
        with self.assertRaisesRegex(ValueError, "conflicting SKU"):
            import_workbench(self.db, manifest("BAD", "US", "123456"))
        self.assertNotIn("BAD", facts(self.db)["order"])

    def test_pending_broker_packet_cannot_change_silently(self):
        row = facts(self.db)["filing"]["F-security"]
        digest0 = run(self.db, demo.DATE, demo.NOW)["stages"][9]["result"][0]["scopeDigest"]
        with transaction(self.db):
            write_fact(
                self.db, {**row, "revision": 2, "transport": {**row["transport"], "documentRef": "different"}}
            )
        after = run(self.db, demo.DATE, demo.NOW)["stages"][9]["result"][0]
        self.assertNotEqual(digest0, after["scopeDigest"])
        self.assertEqual("review_required", after["status"])
