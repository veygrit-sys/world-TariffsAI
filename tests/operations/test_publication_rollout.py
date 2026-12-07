from datetime import timedelta
from hashlib import sha256
from tempfile import TemporaryDirectory
from pathlib import Path
import unittest
from unittest.mock import patch
from operations import demo
from operations.catalog import search
from operations.cycle import run
from operations.holds import acknowledge, review_source
from operations.intake import assemble_pages, shopify_snapshot
from operations.publications import index_publication, observations, read_original, OFFICIAL_COPIES, REGISTRY
from operations.store import connect
from operations.web import api


class PublicationRollout(unittest.TestCase):
    def setUp(self):
        self.db = demo.database()
        self.addCleanup(self.db.close)

    def test_hold_inbox_recovery_and_replay(self):
        db, now = self.db, demo.NOW
        run(db, demo.DATE, now)
        h = "a" * 64
        db.execute("UPDATE observations SET state='changed',hash=? WHERE country='US'", (h,))
        first = run(db, demo.DATE, now)
        self.assertEqual(first["sourceHolds"][0]["status"], "source_changed")
        self.assertEqual(1, len(first["sourceInbox"]))
        db.execute("UPDATE observations SET state='incomplete' WHERE country='US'")
        self.assertEqual("source_unavailable", run(db, demo.DATE, now)["sourceHolds"][0]["status"])
        db.execute("UPDATE observations SET state='unchanged' WHERE country='US'")
        self.assertEqual("source_changed", run(db, demo.DATE, now)["sourceHolds"][0]["status"])
        with self.assertRaises(ValueError):
            review_source(db, "O-1", "b" * 64, {"ref": "review", "sha256": h})
        review_source(db, "O-1", h, {"ref": "review", "sha256": h})
        recovered = run(db, demo.DATE, now)
        self.assertEqual([], recovered["sourceHolds"])
        self.assertEqual(4, len(recovered["sourceInbox"]))
        notice = recovered["sourceInbox"][0]["id"]
        acknowledge(db, notice, now.isoformat())
        self.assertEqual(run(db, demo.DATE, now), run(db, demo.DATE, now))
        stale = run(db, demo.DATE, now + timedelta(hours=40))
        self.assertEqual("source_unavailable", stale["sourceHolds"][0]["status"])

    def test_source_notification_survives_process_restart(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "merchant.sqlite"
            target = connect(path, "example-operations")
            self.db.backup(target)
            run(target, demo.DATE, demo.NOW)
            target.execute("UPDATE observations SET state='incomplete' WHERE country='US'")
            held = run(target, demo.DATE, demo.NOW)
            target.close()
            reopened = connect(path, "example-operations")
            self.addCleanup(reopened.close)
            self.assertEqual(held, run(reopened, demo.DATE, demo.NOW))
            reopened.execute("UPDATE observations SET state='unchanged' WHERE country='US'")
            cleared = run(reopened, demo.DATE, demo.NOW)
            self.assertEqual([], cleared["sourceHolds"])
            self.assertEqual(
                {"recovered", "source_unavailable"}, {n["event"] for n in cleared["sourceInbox"]}
            )

    def test_original_accepts_published_representation_and_checks_hash(self):
        raw = b"official publication"
        digest = sha256(raw).hexdigest()
        for source_id in ("co_dian_decreto_1881", "pk_fbr_first_schedule_2026_27", "br_mdic_gecex_272"):
            source = REGISTRY[source_id]
            with self.subTest(source=source_id), patch("operations.feeds.download", return_value=raw) as fetch:
                self.assertEqual(raw, read_original(source, digest, None))
                fetch.assert_called_once_with(source["url"], 128 * 1024 * 1024, {"Accept": "*/*"})
                with self.assertRaisesRegex(ValueError, "hash differs"):
                    read_original(source, "0" * 64, None)

    def test_range_registered_edition_requires_the_observed_original(self):
        source = REGISTRY["mu_mra_integrated_tariff_2026"]
        raw = b"complete PDF from the registered source"
        digest = sha256(raw).hexdigest()

        def acquire(args, **kwargs):
            self.assertEqual(source["id"], args[args.index("--source-ids") + 1])
            self.assertEqual("MU", args[args.index("--sources") + 1])
            directory = Path(args[args.index("--output") + 1])
            (directory / digest).write_bytes(raw)

        with patch("operations.publications.run", side_effect=acquire):
            self.assertEqual(raw, read_original(source, digest, None))
            with self.assertRaisesRegex(ValueError, "hash differs"):
                read_original(source, "0" * 64, None)

    def test_partial_observation_never_uses_previous_complete_hash(self):
        source = REGISTRY["uemoa_tec_2022"]
        stamp = demo.NOW.isoformat()
        doc = {"kind": "base_schedule", "url": source["url"], "sha256": "a" * 64}
        row = {
            "result": "incomplete",
            "attemptedAt": stamp,
            "documents": [{**doc, "sha256": "b" * 64}],
            "partialDocuments": [doc],
        }
        self.assertEqual(
            ("a" * 64, {"NE": stamp}), observations(source, {"countries": {"NE": row}}, demo.NOW)
        )
        with self.assertRaises(ValueError):
            observations(source, {"countries": {"NE": {**row, "partialDocuments": []}}}, demo.NOW)

    def test_cross_country_membership_only_for_verified_original(self):
        from operations.store import utc

        source = REGISTRY["eac_cet_june_2025_rra"]
        raw, stamp = b"verified original", utc()
        doc = {"kind": "base_schedule", "url": source["url"], "sha256": sha256(raw).hexdigest()}
        row = {"result": "unchanged", "observedAt": stamp, "documents": [doc]}
        ledger = {"countries": {"KE": row}}
        with (
            TemporaryDirectory() as tmp,
            patch(
                "operations.publications.parse_rows", return_value=[("96091000", "Pencils", [{"page": 30}])]
            ),
        ):
            path = Path(tmp) / (source["id"] + ".pdf")
            path.write_bytes(b"changed original")
            with self.assertRaises(ValueError):
                index_publication(self.db, "PUB-EAC", ledger, tmp)
            path.write_bytes(raw)
            self.assertEqual(1, index_publication(self.db, "PUB-EAC", ledger, tmp))
            self.assertEqual("KE", search(self.db, "KE", "960910")[0][0]["country"])
            self.assertEqual(0, search(self.db, "BI", "960910")[1])
            self.assertNotIn("PUB-EAC", [r["feed"] for r in search(self.db, "US", "96091000")[0]])

    def test_official_copy_requires_original_hash_and_records_download_location(self):
        from operations.store import utc

        source = REGISTRY["eac_cet_june_2025_rra"]
        raw = b"matching EAC publication"
        stamp, digest = utc(), sha256(raw).hexdigest()
        doc = {"kind": "base_schedule", "url": source["url"], "sha256": digest}
        ledger = {"countries": {"KE": {"result": "unchanged", "observedAt": stamp, "documents": [doc]}}}
        with patch("operations.publications.download_document", return_value=b"changed") as first:
            with self.assertRaisesRegex(ValueError, "hash differs"):
                index_publication(self.db, "PUB-EAC", ledger)
            first.assert_called_once()
        with patch("operations.publications.download_document", side_effect=[TimeoutError(), b"changed"]):
            with self.assertRaisesRegex(ValueError, "hash differs"):
                index_publication(self.db, "PUB-EAC", ledger)
        with (
            patch("operations.publications.download_document", side_effect=[TimeoutError(), raw]),
            patch("operations.publications.parse_rows", return_value=[("96091000", "Pencils", [])]),
        ):
            self.assertEqual(1, index_publication(self.db, "PUB-EAC", ledger))
            receipt = self.db.execute("SELECT url,hash,checked FROM feeds WHERE id='PUB-EAC'").fetchone()
            self.assertEqual((OFFICIAL_COPIES[source["id"]], digest, stamp), tuple(receipt))

    def test_shopify_minimized_snapshot_cannot_create_live_order(self):
        db = connect(":memory:", "store-a")
        self.addCleanup(db.close)
        data = {
            "shop": {"myshopifyDomain": "example.myshopify.com", "plan": {"partnerDevelopment": True}},
            "order": {
                "legacyResourceId": "1",
                "test": False,
                "currencyCode": "USD",
                "updatedAt": "2026-12-01T08:00:00Z",
                "shippingAddress": {"countryCodeV2": "US"},
                "lineItems": {
                    "pageInfo": {"hasNextPage": False},
                    "nodes": [{"sku": "SKU", "currentQuantity": 1, "variant": None}],
                },
            },
        }
        a = shopify_snapshot(db, data, "example.myshopify.com")
        self.assertEqual("test", a["mode"])
        self.assertIn("dispatch_country", a["missing"])
        self.assertIn("customs_valuation", a["missing"])
        self.assertEqual("duplicate", shopify_snapshot(db, data, "example.myshopify.com")["ingest"])
        self.assertEqual(0, db.execute("SELECT count(*) FROM channel_orders").fetchone()[0])
        data["order"]["lineItems"]["pageInfo"]["hasNextPage"] = True
        with self.assertRaises(ValueError):
            shopify_snapshot(db, data, "example.myshopify.com")

    def test_snapshot_pages_must_belong_to_one_revision(self):
        def page(after, has_more, cursor, item, version):
            return {
                "after": after,
                "data": {
                    "shop": {"myshopifyDomain": "example.myshopify.com"},
                    "order": {
                        "updatedAt": version,
                        "lineItems": {
                            "pageInfo": {"hasNextPage": has_more, "endCursor": cursor},
                            "nodes": [{"id": item}],
                        },
                    },
                },
            }

        pages = [page(None, True, "page-1", "line-a", "v1"), page("page-1", False, "page-2", "line-b", "v1")]
        self.assertEqual(2, len(assemble_pages(pages)["order"]["lineItems"]["nodes"]))
        with self.assertRaises(ValueError):
            assemble_pages(pages[:1])
        with self.assertRaises(ValueError):
            assemble_pages([pages[0], page("page-1", False, "page-2", "line-a", "v1")])
        with self.assertRaises(ValueError):
            assemble_pages([pages[0], page("page-1", False, "page-2", "line-b", "v2")])

    def test_international_is_opt_in_and_cannot_be_used_for_rates(self):
        self.db.execute("INSERT INTO international_hs VALUES('960910','Pencils')")
        result = api(self.db, "/api/operations/catalog", "country=TO&scope=international&code=960910")
        self.assertEqual("international_hs6", result["rows"][0]["scope"])
        self.assertEqual(0, search(self.db, "TO", "960910")[1])
