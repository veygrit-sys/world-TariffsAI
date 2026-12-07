import base64
from datetime import timedelta
import hashlib
import hmac
import json
from pathlib import Path
import tempfile
import unittest

from operations import demo
from operations.commerce import shopify_cart, shopify_webhook
from operations.cycle import run, sync_watch
from operations.feeds import gb_line, install_lines, install_screening, us_lines
from operations.partners import accept_receipt, queue, send
from operations.store import canonical, connect, digest, facts, import_facts, ROOT, transaction, write_fact


class Operations(unittest.TestCase):
    def setUp(self):
        self.db = demo.database()
        self.addCleanup(self.db.close)

    def report(self):
        return run(self.db, demo.DATE, demo.NOW)

    def stages(self):
        return {v["id"]: v["result"] for v in self.report()["stages"]}

    def add(self, **row):
        with transaction(self.db):
            write_fact(self.db, row)

    def test_fifteen_ordered_repeatable(self):
        a = self.report()
        self.assertEqual(list(range(1, 16)), [s["number"] for s in a["stages"]])
        self.assertEqual(a, self.report())
        self.assertEqual(1, self.db.execute("select count(*) from cycles").fetchone()[0])
        self.assertEqual(0, import_facts(self.db, demo.fixture()))

    def test_atomic_import_on_conflict(self):
        new = {"kind": "party", "id": "NEW", "revision": 1, "name": "Acme"}
        changed = {**new, "name": "Conflict"}
        with self.assertRaises(ValueError):
            import_facts(self.db, {"merchant": demo.MERCHANT, "records": [new, changed]})
        self.assertNotIn("NEW", facts(self.db)["party"])

    def test_destination_coverage_distinguishes_watched_and_indexed(self):
        rows = self.report()["destinationCoverage"]
        self.assertEqual(248, len(rows))
        self.assertEqual(["DEMO-US"], rows["US"]["indexedFeeds"])
        self.assertEqual("unobserved", rows["XK"]["status"])
        self.assertEqual([], rows["JP"]["indexedFeeds"])
        self.db.execute("UPDATE observations SET stamp='2025-01-01T00:00:00Z' WHERE country='US'")
        self.assertEqual("overdue", self.report()["destinationCoverage"]["US"]["status"])

    def test_tenant_boundaries(self):
        with tempfile.TemporaryDirectory() as t:
            path = Path(t) / "ledger.sqlite"
            connect(path, "A").close()
            with self.assertRaises(ValueError):
                connect(path, "B")
        with self.assertRaises(ValueError):
            import_facts(self.db, {"merchant": "B", "records": []})

    def test_goods_without_orders_are_classified(self):
        self.add(
            id="SPARE",
            kind="product",
            revision=1,
            description="Sample pencil",
            origin="JP",
            codes={"US": "960910"},
        )
        self.assertIn("SPARE", [r["sku"] for r in self.stages()["classification"]])

    def test_published_data_and_bounded_estimate(self):
        s = self.stages()
        self.assertEqual("9609109999", s["classification"][0]["candidates"][0]["code"])
        self.assertEqual([100, 100], s["cart"][0]["indicativeBaseDutyMinor"])
        self.assertFalse(s["cart"][0]["collectible"])
        self.assertEqual(["O-1"], s["impact"][0]["openOrders"])
        self.assertEqual("published_reference", s["tariffs"][0]["status"])

    def test_unknown_or_stale_rates_hold_all_cart_amounts(self):
        self.db.execute("update feeds set error='failure' where id='DEMO-US'")
        self.assertIsNone(self.stages()["cart"][0]["indicativeBaseDutyMinor"])
        self.db.execute("update feeds set error=NULL")
        self.db.execute("update observations set hash=?", (digest("new policy"),))
        self.assertIsNone(self.stages()["cart"][0]["indicativeBaseDutyMinor"])

    def test_changed_tariff_targets_pending_orders(self):
        before = facts(self.db)["order"]["O-1"]
        self.add(**{**before, "id": "shipped", "state": "shipped"})
        install_lines(
            self.db,
            "DEMO-US",
            "US",
            "https://example.invalid",
            digest("changed"),
            [("9609109999", "Changed", [])],
            demo.NOW.isoformat(),
        )
        s = self.stages()
        self.assertTrue(all(v["openOrders"] == ["O-1"] for v in s["impact"]))
        self.assertIsNone(s["cart"][0]["indicativeBaseDutyMinor"])

    def test_watch_country_change_reaches_unclassified_skus(self):
        ledger = json.loads((ROOT / "monitoring/observations.json").read_bytes())
        self.db.execute("delete from observations")
        self.assertEqual(248, sync_watch(self.db, ledger))
        row = ledger["countries"]["US"]
        row.update(attemptedAt="2026-12-07T06:00:00.000Z", fingerprint=digest("new"), result="changed")
        sync_watch(self.db, ledger)
        self.assertTrue(any(v["code"] == "" and "O-1" in v["openOrders"] for v in self.stages()["impact"]))

    def test_older_line_and_screening_publications_preserve_current_data(self):
        snapshot = self.report()
        earlier = (demo.NOW - timedelta(hours=1)).isoformat()
        url = "https://example.invalid/older"
        install_lines(self.db, "DEMO-US", "US", url, digest("older rates"), [("12345678", "Older", [])], earlier)
        install_screening(
            self.db, {"results": [{"source": "old", "name": "Older Party"}]}, url, digest("older list"), earlier
        )
        self.assertEqual(snapshot, self.report())

    def test_watch_recovers_and_retains_simultaneous_country_changes(self):
        ledger = json.loads((ROOT / "monitoring/observations.json").read_bytes())
        for c in ("CA", "US"):
            ledger["countries"][c].update(
                attemptedAt="2026-12-06T12:00:00Z", fingerprint=digest("old"), result="unchanged"
            )
        self.db.execute("delete from observations")
        sync_watch(self.db, ledger)
        self.db.execute("UPDATE observations SET state='incomplete' WHERE country='US'")
        sync_watch(self.db, ledger)
        self.assertEqual(
            "unchanged", self.db.execute("SELECT state FROM observations WHERE country='US'").fetchone()[0]
        )
        for c in ("CA", "US"):
            ledger["countries"][c].update(
                attemptedAt="2026-12-06T13:00:00Z", fingerprint=digest("new"), result="changed"
            )
        sync_watch(self.db, ledger)
        self.assertEqual(
            {"CA", "US"},
            {r[0] for r in self.db.execute("SELECT country FROM changes WHERE feed LIKE 'official-watch%'")},
        )
        ledger["countries"]["US"]["fingerprint"] = digest("conflict")
        with self.assertRaisesRegex(ValueError, "conflicting observation"):
            sync_watch(self.db, ledger)

    def test_invalid_subset_is_not_universal(self):
        f = facts(self.db)
        p = f["product"]["PENCIL"]
        self.add(**{**p, "revision": 2, "codes": {"US": "960910"}})
        self.assertIsNone(self.stages()["cart"][0]["indicativeBaseDutyMinor"])

    def test_vat_reports_credit_original_month_and_caps(self):
        self.assertEqual(
            [("2026-11", 100), ("2026-11", -25)],
            [(r["originalPeriod"], r["taxMinor"]) for r in self.stages()["vat"]["rows"]],
        )
        credit = facts(self.db)["vat"]["CREDIT-1"]
        self.add(**{**credit, "id": "CREDIT-2", "taxMinor": 90, "netMinor": 900})
        self.assertEqual("credit_exceeds_original", self.stages()["vat"]["exceptions"][0]["reason"])

    def test_screening_rescreens_aliases_and_expired_list(self):
        s = self.stages()
        self.assertEqual("review_match", s["screening"][0]["status"])
        install_screening(
            self.db,
            {"results": [{"id": "X", "source": "Demo", "name": "Another Party"}]},
            "https://example.invalid",
            digest("fresh"),
            demo.NOW.isoformat(),
        )
        self.assertEqual("no_match_on_checked_list", self.stages()["screening"][0]["status"])
        late = run(self.db, demo.DATE, demo.NOW + timedelta(days=3))
        self.assertEqual("current_list_required", late["stages"][6]["result"][0]["status"])

    def test_license_deduction_and_no_overdraw(self):
        usage = facts(self.db)["usage"]["USE-1"]
        self.add(**{**usage, "id": "USE-2", "units": 101})
        val = self.stages()["licenses"]
        self.assertEqual(90, val["balances"][0]["remainingUnits"])
        self.assertEqual("license_or_order_limit", val["exceptions"][0]["reason"])

    def test_dispatch_country_is_independent_of_origin(self):
        o = facts(self.db)["order"]["O-1"]
        self.add(**{**o, "origin": "CN", "revision": 2})
        self.assertEqual("license_scope_or_date", self.stages()["licenses"]["exceptions"][0]["reason"])

    def test_missing_evidence_creates_supplier_request(self):
        v = facts(self.db)["attestation"]["CERT-1"]
        self.add(**{**v, "revision": 2, "through": "2026-10-01"})
        row = self.stages()["origin"][0]
        self.assertEqual("supplier_evidence_required", row["status"])
        self.assertEqual("CORE", row["supplierRequests"][0]["part"])

    def test_rvc_uses_integer_threshold(self):
        self.assertEqual(8500, self.stages()["origin"][0]["regionalValueBp"])

    def test_drawback_and_stock_match_once(self):
        c = facts(self.db)["claim"]["CLAIM-1"]
        self.add(**{**c, "id": "CLAIM-2"})
        m = facts(self.db)["movement"]["OUT-1"]
        self.add(**{**m, "id": "OUT-2", "units": 35})
        s = self.stages()
        self.assertEqual(90, s["drawback"]["workpapers"][0]["estimatedClaimMinor"])
        self.assertEqual(1, len(s["drawback"]["exceptions"]))
        self.assertEqual(30, s["inventory"]["lots"][0]["remaining"])
        self.assertEqual(1, len(s["inventory"]["exceptions"]))

    def test_market_separates_currency_and_supplier(self):
        t = facts(self.db)["trade"]["TRADE-1"]
        self.add(**{**t, "id": "TRADE-2", "currency": "JPY"})
        self.assertEqual(2, len(self.stages()["market"]["licensedRecords"]))

    def test_partner_idempotency_scope_and_verified_receipt(self):
        report = self.report()
        key = queue(self.db, report, "customs", "F-customs", "test")
        self.assertEqual(key, queue(self.db, report, "customs", "F-customs", "test"))
        secret = "long-test-provider-secret-1234"
        calls = []
        receipt = {"id": "R1", "delivery": key, "mode": "test", "status": "accepted", "reference": "TEST-1"}

        def transport(url, raw, headers):
            calls.append(1)
            self.assertEqual(key, headers["Idempotency-Key"])
            body = canonical(receipt).encode()
            return body, hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()

        for _ in range(2):
            self.assertEqual(
                "accepted",
                send(self.db, key, "https://example.invalid/broker", secret, "test", transport, demo.NOW),
            )
        self.assertEqual([1], calls)
        self.assertEqual("accepted", accept_receipt(self.db, receipt))
        with self.assertRaises(ValueError):
            accept_receipt(self.db, {**receipt, "reference": "other"})

    def test_no_automatic_resend_after_unknown_outcome(self):
        key = queue(self.db, self.report(), "security", "F-security", "test")

        def timeout(*args):
            raise TimeoutError()

        with self.assertRaises(TimeoutError):
            send(
                self.db,
                key,
                "https://example.invalid/ens",
                "very-long-provider-test-secret",
                "test",
                timeout,
                demo.NOW,
            )
        self.assertEqual(
            "uncertain",
            send(
                self.db,
                key,
                "https://example.invalid/ens",
                "very-long-provider-test-secret",
                "test",
                timeout,
                demo.NOW,
            ),
        )

    def test_changed_order_prevents_handoff(self):
        key = queue(self.db, self.report(), "customs", "F-customs", "test")
        o = facts(self.db)["order"]["O-1"]
        self.add(**{**o, "state": "cancelled", "revision": 2})
        self.assertEqual("review_required", self.stages()["customs"][0]["status"])
        with self.assertRaises(ValueError):
            send(self.db, key, "https://example.invalid", "very-long-provider-test-secret", "test", now=demo.NOW)

    def test_shopify_replay_and_address_minimization(self):
        payload = {
            "id": 900,
            "line_items": [{"sku": "PENCIL", "quantity": 2}],
            "currency": "USD",
            "updated_at": demo.NOW.isoformat(),
            "shipping_address": {"country_code": "US", "address1": "private street"},
        }
        raw = canonical(payload).encode()
        secret, shop = "store-app-secret", "test.myshopify.com"
        headers = {
            "x-shopify-shop-domain": shop,
            "x-shopify-topic": "orders/create",
            "x-shopify-event-id": "S-1",
            "x-shopify-hmac-sha256": base64.b64encode(
                hmac.new(secret.encode(), raw, hashlib.sha256).digest()
            ).decode(),
        }
        self.assertEqual("imported", shopify_webhook(self.db, raw, headers, shop, secret))
        self.assertEqual("duplicate", shopify_webhook(self.db, raw, headers, shop, secret))
        self.assertNotIn("private street", canonical(facts(self.db)))
        with self.assertRaises(ValueError):
            shopify_webhook(self.db, raw + b"x", headers, shop, secret)

    def test_shopify_signed_cart(self):
        from urllib.parse import urlencode

        params = {
            "shop": "test.myshopify.com",
            "timestamp": str(int(demo.NOW.timestamp())),
            "destination": "US",
            "currency": "USD",
            "variants": "10001:3",
        }
        msg = "".join(sorted(k + "=" + v for k, v in params.items()))
        params["signature"] = hmac.new(b"secret", msg.encode(), hashlib.sha256).hexdigest()
        out = shopify_cart(self.db, urlencode(params), "test.myshopify.com", "secret", demo.NOW)
        self.assertEqual([30, 30], out["indicativeBaseDutyMinor"])
        with self.assertRaises(ValueError):
            shopify_cart(self.db, urlencode(params), "other.myshopify.com", "secret", demo.NOW)

    def test_us_indentation_and_gb_mismatch(self):
        rows = us_lines(
            [
                {"htsno": "0101", "indent": "0", "description": "Horses"},
                {"htsno": "0101.21.00", "indent": "1", "description": "Pure-bred", "general": "Free"},
            ]
        )
        self.assertIn("Horses / Pure-bred", rows[0][1])
        with self.assertRaises(ValueError):
            gb_line(
                {"data": {"attributes": {"declarable": True, "goods_nomenclature_item_id": "0101210000"}}},
                "9609101000",
            )
