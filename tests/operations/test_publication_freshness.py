from datetime import datetime, timedelta, timezone
import unittest

from operations.publications import REGISTRY, index_batch, observations
from operations.store import connect


NOW = datetime(2026, 12, 20, 22, 34, tzinfo=timezone.utc)
SOURCE = REGISTRY["eac_cet_june_2025_rra"]
DOC = {"kind": "base_schedule", "url": SOURCE["url"], "sha256": "a" * 64}


def complete(stamp=NOW, doc=DOC):
    return {"result": "unchanged", "observedAt": stamp.isoformat(), "documents": [doc]}


def check(**countries):
    return observations(SOURCE, {"countries": countries}, NOW)


class PublicationFreshness(unittest.TestCase):
    def test_freshness_limits_and_stale_conflicts(self):
        oldest = NOW - timedelta(hours=36)
        latest = NOW + timedelta(minutes=5)
        stale = complete(oldest - timedelta(milliseconds=1), {**DOC, "sha256": "b" * 64})
        self.assertEqual(
            check(KE=complete(oldest), BI=complete(latest), UG=stale),
            (DOC["sha256"], {"KE": oldest.isoformat(), "BI": latest.isoformat()}),
        )
        with self.assertRaisesRegex(ValueError, "stale observation"):
            check(KE=stale)
        with self.assertRaisesRegex(ValueError, "future observation"):
            check(KE=complete(latest + timedelta(milliseconds=1)))

    def test_conflict_requires_two_disagreeing_fresh_hashes(self):
        other = {**DOC, "sha256": "b" * 64}
        with self.assertRaisesRegex(ValueError, "conflicting publication hashes"):
            check(KE=complete(), BI=complete(doc=other))
        with self.assertRaisesRegex(ValueError, "invalid SHA-256"):
            check(KE=complete(doc={**DOC, "sha256": "broken"}))

    def test_unobserved_and_mismatched_documents_are_distinct(self):
        with self.assertRaisesRegex(ValueError, "missing observation"):
            check()
        for doc in ({**DOC, "kind": "territorial_scope"}, {**DOC, "url": SOURCE["url"] + "?other"}):
            with self.subTest(doc=doc), self.assertRaisesRegex(ValueError, "missing base schedule"):
                check(KE=complete(doc=doc))

    def test_malformed_time_does_not_discard_another_territory(self):
        for stamp in (None, 42, "not a date", "2026-12-20T22:34:00"):
            row = {**complete(), "observedAt": stamp}
            with self.subTest(stamp=stamp):
                with self.assertRaisesRegex(ValueError, "invalid observation time"):
                    check(KE=row)
                self.assertEqual(check(KE=row, BI=complete()), check(BI=complete()))

    def test_incomplete_attempt_ignores_saved_complete_document_and_unrelated_failures(self):
        failed = {"reason": "SOURCE_HTTP_500", "url": SOURCE["url"]}
        unrelated = {"reason": "SOURCE_HTTP_403", "url": SOURCE["url"] + "?other"}
        row = {
            **complete(),
            "result": "incomplete",
            "attemptedAt": NOW.isoformat(),
            "failures": [unrelated, failed],
        }
        with self.assertRaisesRegex(ValueError, "SOURCE_HTTP_500") as error:
            check(KE=row)
        self.assertNotIn("SOURCE_HTTP_403", str(error.exception))
        with self.assertRaisesRegex(ValueError, "SOURCE_HTTP_500"):
            check(KE={**row, "partialDocuments": [DOC]})
        partial = {**row, "partialDocuments": [DOC], "failures": [unrelated]}
        self.assertEqual(check(KE=partial), check(KE=complete()))
        with self.assertRaisesRegex(ValueError, "stale observation"):
            check(KE={**partial, "attemptedAt": (NOW - timedelta(hours=37)).isoformat()})

    def test_batch_identifies_missing_chapter_and_continues(self):
        db = connect(":memory:", "publication-test")
        self.addCleanup(db.close)
        chapter = REGISTRY["bz_customs_first_schedule_001"]
        row = {
            "result": "incomplete",
            "attemptedAt": datetime.now(timezone.utc).isoformat(),
            "failures": [{"url": chapter["url"], "reason": "SOURCE_HTTP_500"}],
        }
        result = index_batch(db, ["BZ", "KR"], {"countries": {"BZ": row}})
        self.assertIn(chapter["id"], result["BZ"]["error"])
        self.assertIn("SOURCE_HTTP_500", result["BZ"]["error"])
        self.assertIn("missing observation", result["KR"]["error"])
