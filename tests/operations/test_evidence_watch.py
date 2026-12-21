from collections import Counter
from datetime import date, timedelta
from hashlib import sha256
from contextlib import redirect_stdout
import io
import importlib.util
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from operations.evidence_watch import ROOT, SHARDS, select_sources, watch


DAY = date(2026, 12, 21)


def key(url):
    return sha256(url.encode()).hexdigest()


def review(source_id, days=30, checked=DAY, links=()):
    return dict(id=source_id, decision="verified", checkedOn=checked.isoformat(), reviewBy=(DAY + timedelta(days=days)).isoformat(),
                evidence=[{"url": link} for link in links])


class EvidenceWatchTests(TestCase):
    def test_actual_week_has_no_shard_overlap_and_only_two_daily_originals(self):
        catalog = json.loads((ROOT / "data/classification-catalog.json").read_bytes())
        reviews = json.loads((ROOT / "data/classification-reviews.json").read_bytes())
        baseline = json.loads((ROOT / "monitoring/classification-p0.json").read_bytes())
        daily = {key(s["pendingOriginalUrl"].split("#")[0]) for s in reviews["entries"] if s.get("pendingOriginalUrl")}
        week = Counter()
        for offset in range(7):
            day = DAY + timedelta(days=offset)
            seen = set()
            for shard in range(SHARDS):
                sources, _ = select_sources(catalog, reviews, day, shard)
                urls = {key(s["url"]) for s in sources}
                self.assertTrue(seen.isdisjoint(urls))
                seen.update(urls)
            self.assertTrue(daily <= seen)
            self.assertEqual(seen, {key(s["url"]) for s in select_sources(catalog, reviews, day)[0]})
            week.update(seen)
        self.assertEqual(week, Counter({s["urlSha256"]: 7 if s["urlSha256"] in daily else 1
                                        for s in baseline["documents"]}))

    def test_nothing_due_makes_no_requests_and_no_removed_alerts(self):
        url = "https://example.org/one"
        catalog = {"version": "demo", "sources": [{"id": "a", "url": url}], "rules": []}
        baseline = {"documents": [{"urlSha256": key(url), "state": "http_503"}]}
        for row in (review("a", 31), review("a", 10, DAY + timedelta(days=1)),
                    dict(review("a"), decision="hold", reviewBy=None), {"id": "a", "decision": "hold"}):
            result = watch(catalog, {"entries": [row]}, baseline, DAY, lambda *_: self.fail("unexpected read"))
            self.assertEqual(result["documentCount"], 0)
            self.assertEqual(result["dueSourceCount"], 0)
            self.assertEqual(result["comparisonCounts"], {})
            self.assertFalse(result["affectedRules"])
        with self.assertRaises(ValueError):
            select_sources(catalog, {"entries": []}, DAY, 4)
        with self.assertRaises(ValueError):
            select_sources(catalog, {"entries": [dict(review("a"), pendingOriginalUrl=url + "2")]}, DAY)

    def test_shared_supplement_compared_once_and_impacts_both_rules(self):
        urls = [f"https://example.org/{i}" for i in range(200)
                if (int(key(f"https://example.org/{i}"), 16) // SHARDS) % 7 == DAY.weekday()]
        a, b, shared, same, fresh = urls[:5]
        catalog = {"version": "demo",
                   "sources": [{"id": "a", "url": a}, {"id": "b", "url": b}],
                   "rules": [{"id": "ra", "country": "JP", "hs6": "480540", "sourceIds": ["a"]},
                             {"id": "rb", "country": "US", "hs6": "691200", "sourceIds": ["b"]}]}
        reviews = {"entries": [review("a", 30, links=[shared + "#1", same]),
                               review("b", -1, DAY - timedelta(days=5), [shared + "#2", fresh])]}
        baseline = {"documents": [
            {"urlSha256": key(a), "state": "body_received", "sha256": key("old")},
            {"urlSha256": key(b), "state": "http_503"},
            {"urlSha256": key(shared), "state": "body_received", "sha256": key("old")},
            {"urlSha256": key(same), "state": "body_received", "sha256": key("private text")},
            {"urlSha256": key("off-cycle"), "state": "http_404"},
        ]}
        calls = []

        def fetch(url, limit):
            calls.append(url)
            if url == shared:
                raise OSError("private error")
            return b"private text"

        prior = json.dumps((catalog, reviews, baseline))
        result = watch(catalog, reviews, baseline, DAY, fetch)
        self.assertCountEqual(calls, urls[:5])
        self.assertEqual((result["dueSourceCount"], result["overdueSourceCount"]), (2, 1))
        self.assertEqual(result["comparisonCounts"], {
            "changed": 1, "recovered": 1, "unavailable": 1, "unchanged": 1, "new": 1,
        })
        docs = {d["urlSha256"]: d for d in result["documents"]}
        self.assertEqual(docs[key(shared)]["ruleIds"], ["ra", "rb"])
        self.assertEqual(docs[key(a)]["ruleIds"], ["ra"])
        self.assertEqual(docs[key(b)]["previousState"], "http_503")
        self.assertNotIn("ruleIds", docs[key(same)])
        self.assertCountEqual(result["affectedRules"], [
            {"id": "ra", "country": "JP", "hs6": "480540"},
            {"id": "rb", "country": "US", "hs6": "691200"},
        ])
        self.assertNotIn("private", json.dumps(result))
        self.assertNotIn("example.org", json.dumps(result))
        self.assertFalse(result["approved"] or result["updatesCatalog"] or result["updatesReviews"])
        self.assertEqual(prior, json.dumps((catalog, reviews, baseline)))

    def test_timeout_is_visible_in_existing_artifact_even_when_ledger_fails(self):
        spec = importlib.util.spec_from_file_location("check_editions", ROOT / "scripts/check-publication-editions.py")
        script = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(script)
        with TemporaryDirectory() as tmp:
            path, log = Path(tmp) / "editions-1.json", Path(tmp) / "summary.md"
            with patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(log)}), \
                    patch.object(script.sys, "argv", ["check", "1", str(path)]), \
                    patch.object(script.subprocess, "run", side_effect=subprocess.TimeoutExpired("worker", 240)), \
                    patch.object(script, "read_watch", side_effect=OSError("ledger unavailable")):
                with self.assertRaises(OSError), redirect_stdout(io.StringIO()):
                    script.main()
            report = json.loads(path.read_bytes())
            self.assertEqual(report["classificationEvidence"]["error"], "TimeoutExpired")
            self.assertIn("incomplete", log.read_text())
            self.assertTrue(all("error" in e for e in report["editions"].values()))
