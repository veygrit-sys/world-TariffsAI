from hashlib import sha256
from io import BytesIO
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from operations.feeds import NoRedirect, download, download_document, refresh
from operations.store import connect

BASE = "https://data.api.trade.gov.uk/v1/datasets/uk-tariff-2021-01-01/versions/"
SUFFIX = "/tables/commodities-report/data?format=csv&download"
LATEST = BASE + "latest" + SUFFIX
EDITION = BASE + "v4.0.1689" + SUFFIX


def response(body, length=None, status=200):
    reply = BytesIO(body)
    reply.status = status
    reply.headers = {"Content-Length": str(len(body) if length is None else length)}
    return reply


def error(code, headers=None):
    return HTTPError(LATEST, code, "test", headers or {}, BytesIO())


class FeedRecovery(unittest.TestCase):
    def setUp(self):
        self.db = connect(":memory:", "feed-test")
        self.addCleanup(self.db.close)
        opener = patch("operations.feeds.build_opener")
        delay = patch("operations.feeds.sleep")
        self.build = opener.start()
        self.addCleanup(opener.stop)
        self.open = self.build.return_value.open
        self.sleep = delay.start()
        self.addCleanup(delay.stop)

    def test_retries_transient_public_read_only_once(self):
        for failure in (TimeoutError(), URLError(ConnectionResetError()), error(503), response(b"ab", 3)):
            with self.subTest(failure=failure):
                self.open.reset_mock()
                self.open.side_effect = [failure, response(b"abc")]
                self.assertEqual(download_document(EDITION), b"abc")
                self.assertEqual([c.args[0].full_url for c in self.open.call_args_list], [EDITION, EDITION])
        self.open.side_effect = [response(b"ab", 3), response(b"ab", 3)]
        with self.assertRaisesRegex(OSError, "incomplete publication"):
            download_document(EDITION)

    def test_rate_limit_and_rejected_responses(self):
        self.open.side_effect = [error(429, {"Retry-After": "2"}), response(b"abc")]
        self.assertEqual(download_document(EDITION), b"abc")
        self.sleep.assert_called_once_with(2)
        for failure in (
            error(429, {"Retry-After": "60"}), error(403), error(302), response(b"a", status=206),
            response(b"abcd"), URLError("certificate check failed"),
        ):
            with self.subTest(failure=failure):
                self.open.reset_mock()
                self.open.side_effect = [failure]
                with self.assertRaises((OSError, ValueError)):
                    download_document(EDITION, limit=3)
                self.assertEqual(1, self.open.call_count)

    def test_authenticated_orders_do_not_use_public_retry(self):
        self.open.side_effect = [TimeoutError()]
        with self.assertRaises(TimeoutError):
            download("https://example.org/orders", headers={"Authorization": "Bearer test"})
        self.assertEqual(1, self.open.call_count)

    def test_only_complete_content_range_is_accepted_on_http_200(self):
        complete, partial = response(b"abc"), response(b"ab")
        complete.headers["Content-Range"] = "bytes 0-2/3"
        partial.headers["Content-Range"] = "bytes 0-1/3"
        self.open.side_effect = [complete, partial]
        self.assertEqual(download_document(EDITION), b"abc")
        with self.assertRaisesRegex(ValueError, "partial publication"):
            download_document(EDITION)

    def test_recover_edition_and_only_install_a_valid_csv(self):
        header = "commodity__code,commodity__validity_start,commodity__validity_end,commodity__suffix,commodity__description\n"
        raw = (header + "".join(f"{i:010d},2021-01-01,,80,Test\n" for i in range(1001))).encode()
        self.open.side_effect = [error(502), error(302, {"Location": EDITION}), TimeoutError(), response(raw)]
        self.assertEqual(1001, refresh(self.db, "GB-NOMENCLATURE"))
        self.assertEqual(
            [(c.args[0].get_method(), c.args[0].full_url) for c in self.open.call_args_list],
            [("HEAD", LATEST), ("HEAD", LATEST), ("GET", EDITION), ("GET", EDITION)],
        )
        row = self.db.execute("SELECT url,hash,error FROM feeds").fetchone()
        self.assertEqual((EDITION, sha256(raw).hexdigest(), None), tuple(row))
        newer = BASE + "v4.0.1690" + SUFFIX
        self.open.side_effect = [error(302, {"Location": newer}), response(header.encode())]
        with self.assertRaisesRegex(ValueError, "incomplete UK nomenclature"):
            refresh(self.db, "GB-NOMENCLATURE")
        row = self.db.execute("SELECT url,hash,error FROM feeds").fetchone()
        self.assertEqual((EDITION, sha256(raw).hexdigest(), "refresh_failed"), tuple(row))

    def test_unsupported_head_still_requires_numbered_same_host_redirect(self):
        self.open.side_effect = [error(405), error(302, {"Location": EDITION.replace("trade.gov.uk", "example.org")})]
        with self.assertRaisesRegex(ValueError, "unrecognized UK dataset edition"):
            refresh(self.db, "GB-NOMENCLATURE")
        self.assertEqual([c.args[0].get_method() for c in self.open.call_args_list], ["HEAD", "GET"])
        self.assertTrue(all(isinstance(c.args[0], NoRedirect) for c in self.build.call_args_list))

    def test_forbidden_head_never_falls_back_to_get(self):
        self.open.side_effect = [error(403)]
        with self.assertRaises(HTTPError):
            refresh(self.db, "GB-NOMENCLATURE")
        self.assertEqual(1, self.open.call_count)
        self.assertEqual("HEAD", self.open.call_args.args[0].get_method())
