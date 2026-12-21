from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from urllib.error import HTTPError

from operations.classification_audit import audit, extract, find_codes

CATALOG = {
    "version": "demo",
    "sources": [{"id": "a", "url": "https://example.org/p#p1"},
                {"id": "b", "url": "https://example.org/p#p2"},
                {"id": "c", "url": "https://example.org/q"}],
    "rules": [{"sourceIds": ["a"], "hs6": "090111"}, {"sourceIds": ["b", "c"], "hs6": "090122"}],
}


class ClassificationAuditTests(TestCase):
    def test_read_once_per_document_and_do_not_count_hidden_data_as_a_match(self):
        calls = []

        def read(url, limit):
            calls.append(url)
            if url.endswith("q"):
                raise HTTPError(url, 503, "busy", {}, None)
            return b"<html><script>090122</script><p>0901.11.00</p></html>"

        result = audit(CATALOG, read)
        self.assertEqual(len(calls), 2)
        self.assertEqual(result["sourceCount"], 3)
        self.assertEqual(result["statusCounts"], {"body_received": 1, "http_503": 1})
        self.assertEqual(result["documents"][0]["codeHits"], {"090111": 1})
        self.assertEqual(result["documents"][0]["missingCodes"], ["090122"])
        self.assertFalse(result["approved"] or result["updatesCatalog"])

    def test_interrupted_or_failed_entries_are_not_reused(self):
        calls = []

        def read(url, limit):
            calls.append(url)
            return b"0901 2200" if url.endswith("p") else b""

        with TemporaryDirectory() as path:
            session = Path(path)
            audit(CATALOG, read, resume=session)
            again = audit(CATALOG, read, resume=session)
            self.assertEqual(calls.count("https://example.org/p"), 1)
            self.assertEqual(calls.count("https://example.org/q"), 2)
            self.assertEqual(again["documentsWithCodeHits"], 1)
            for file in session.glob("*.json"):
                file.write_text("{")
            audit(CATALOG, read, resume=session)
            self.assertEqual(len(calls), 5)

    def test_partial_pdfs_and_untrusted_locations_do_not_pass(self):
        self.assertEqual(extract(b"%PDF-1.5 unfinished")[0], "invalid_pdf")
        self.assertEqual(find_codes("7090111\f09 01 22", ["090111", "090122"]), {"090122": 2})
        with self.assertRaises(ValueError):
            audit(dict(CATALOG, sources=[{"id": "a", "url": "http://example.org"}]), None)

    def test_supplementary_urls_deduplicate_and_comparison_is_by_document(self):
        from operations.classification_audit import with_review_evidence, compare_documents
        extra = with_review_evidence(CATALOG, {"entries": [
            {"id": "a", "evidence": [{"url": "https://example.org/p#other"}, {"url": "https://example.org/new"}]}
        ]})
        before = audit(CATALOG, lambda url, limit: b"first")
        after = audit(extra, lambda url, limit: b"first" if url.endswith("p") else b"new")
        self.assertEqual((after["sourceCount"], after["documentCount"]), (3, 3))
        self.assertEqual(compare_documents(after, before)["counts"], {"unchanged": 1, "changed": 1, "new": 1})
        failed = audit(CATALOG, lambda url, limit: b"")
        self.assertEqual(compare_documents(failed, after)["counts"], {"unavailable": 2, "removed": 1})
        self.assertEqual(compare_documents(before, failed)["counts"], {"recovered": 2})
        self.assertFalse(after["approved"] or after["updatesCatalog"])
        with self.assertRaises(ValueError):
            with_review_evidence(CATALOG, {"entries": [{"id": "absent", "evidence": []}]})

    def test_resume_refetches_a_corrupt_private_copy(self):
        calls = []
        def read(url, limit):
            calls.append(url)
            return url.encode()
        with TemporaryDirectory() as tmp:
            cache = Path(tmp)
            resume = cache / "session"
            before = audit(CATALOG, read, cache=cache, resume=resume)
            row = before["documents"][0]
            (cache / row["sha256"]).write_bytes(b"x" * row["size"])
            after = audit(CATALOG, read, cache=cache, resume=resume)
            self.assertEqual(len(calls), 3)
            self.assertEqual(after["documents"][0]["sha256"], row["sha256"])
