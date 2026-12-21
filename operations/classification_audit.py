"""Check only the bundled public classification sources. No automatic approval.

The code hits below are document triage signals. An index, an old schedule
or a different product can contain exactly the same digits.
"""
import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from html import unescape
import json
from pathlib import Path
import re
from subprocess import run, TimeoutExpired, DEVNULL
from shutil import which
from tempfile import NamedTemporaryFile, TemporaryDirectory
from threading import Lock
from urllib.error import HTTPError
from urllib.parse import urlsplit

from .feeds import download_document

ROOT = Path(__file__).resolve().parents[1]
MAX_BYTES = 32 * 1024 * 1024
MAX_TEXT = 12 * 1024 * 1024


def extract(raw):
    if raw.startswith(b"%PDF-"):
        if b"%%EOF" not in raw[-2048:]:
            return "invalid_pdf", ""
        with TemporaryDirectory() as directory:
            out = Path(directory) / "source.txt"
            try:
                prefix = ["prlimit", "--as=268435456", "--fsize=12582912", "--"] if which("prlimit") else []
                result = run([*prefix, "pdftotext", "-layout", "-f", "1", "-l", "180", "-", str(out)],
                             input=raw, stdout=DEVNULL, stderr=DEVNULL, timeout=20)
            except (TimeoutExpired, OSError):
                return "pdf_unreadable", ""
            if result.returncode or not out.exists() or out.stat().st_size > MAX_TEXT:
                return "pdf_unreadable", ""
            return "pdf", out.read_text(encoding="utf-8", errors="replace")
    if raw.startswith((b"PK\x03\x04", b"\xd0\xcf\x11\xe0")):
        return "workbook_or_archive", ""
    if b"\x00" in raw[:1024] or len(raw) > 3 * 1024 * 1024:
        return "other", ""
    text = raw.decode("utf-8-sig", errors="replace")
    if re.search(r"<(?:html|!DOCTYPE|body)\b", text[:4096], re.I):
        text = re.sub(r"<(script|style)\b[^>]*>.*?</\1\s*>", " ", text, flags=re.I | re.S)
        return "html", unescape(re.sub(r"<[^>]{1,4096}>", " ", text))
    return "text", text


def find_codes(text, expected):
    hits = {}
    for code in sorted(set(expected)):
        pattern = r"(?<!\d)" + r"[. \t\u00a0]{0,3}".join((code[:2], code[2:4], code[4:]))
        # National subdivisions may follow the six-digit HS prefix.
        match = re.search(pattern + r"(?:\d{0,6})(?!\d)", text)
        if match:
            hits[code] = text.count("\f", 0, match.start()) + 1
    return hits


def with_review_evidence(catalog, reviews):
    """Add evidence URLs without mixing up source counts and document counts."""
    ids = {row["id"] for row in catalog["sources"]}
    pairs = {(s["id"], s["url"].split("#")[0]) for s in catalog["sources"]}
    for row in reviews["entries"]:
        if row["id"] not in ids:
            raise ValueError("Review refers to an unknown source")
        pairs.update((row["id"], e["url"].split("#")[0]) for e in row["evidence"])
    return {**catalog, "sources": [dict(id=i, url=u) for i, u in sorted(pairs)]}


def compare_documents(report, baseline):
    """Compare bytes per URL. A failed download cannot become a positive match."""
    previous = {row["urlSha256"]: row for row in baseline["documents"]}
    changes = {}
    for row in report["documents"]:
        key = row["urlSha256"]
        before = previous.pop(key, None)
        if row["state"] != "body_received":
            result = "unavailable"
        elif before is None:
            result = "new"
        elif before["state"] != "body_received":
            result = "recovered"
        else:
            result = "unchanged" if row["sha256"] == before["sha256"] else "changed"
        changes[key] = result
    changes.update({key: "removed" for key in previous})
    return {"counts": dict(Counter(changes.values())), "byUrlSha256": changes}


def valid_copy(cache, digest, size):
    if not cache:
        return True
    path = cache / digest
    return (path.is_file() and path.stat().st_size == size and 0 < size <= MAX_BYTES
            and sha256(path.read_bytes()).hexdigest() == digest)


def audit(catalog, fetch, workers=2, cache=None, checkpoint=None, resume=None):
    """Resume only completed reads for the same URL and expected codes, for up to 12 hours."""
    if resume:
        resume.mkdir(mode=0o700, parents=True, exist_ok=True)
    by_url = defaultdict(list)
    targets = defaultdict(set)
    for source in catalog["sources"]:
        url = urlsplit(source["url"])
        if url.scheme != "https" or not url.hostname or url.username or url.password:
            raise ValueError("Invalid registered public source")
        by_url[url._replace(fragment="").geturl()].append(source["id"])
    for rule in catalog["rules"]:
        for key in rule["sourceIds"]:
            targets[key].add(rule["hs6"])
    locks = {urlsplit(url).hostname: Lock() for url in by_url}

    def inspect(url):
        ids = sorted(by_url[url])
        expected = sorted(set().union(*(targets[key] for key in ids)))
        row = dict(ids=ids, expected=expected, observedAt=datetime.now(timezone.utc).isoformat())
        try:
            with locks[urlsplit(url).hostname]:
                raw = fetch(url, MAX_BYTES)
        except HTTPError as exc:
            return dict(row, state="http_" + str(exc.code))
        except (OSError, ValueError, RuntimeError) as exc:
            return dict(row, state="read_failed", reason=type(exc).__name__)
        if not raw or len(raw) > MAX_BYTES:
            return dict(row, state="invalid_size")
        digest = sha256(raw).hexdigest()
        if cache:
            (cache / digest).write_bytes(raw)
        kind, text = extract(raw)
        hits = find_codes(text, expected)
        return dict(row, state="body_received", format=kind, size=len(raw), sha256=digest,
                    codeHits=hits, missingCodes=sorted(set(expected) - hits.keys()))

    def check_one(url):
        key = sha256(url.encode()).hexdigest()
        target = resume / (key + ".json") if resume else None
        if target and target.exists():
            try:
                prior = json.loads(target.read_bytes())
                age = datetime.now(timezone.utc) - datetime.fromisoformat(prior["observedAt"])
                expected = sorted(set().union(*(targets[k] for k in by_url[url])))
                if (prior["state"] == "body_received" and prior["ids"] == sorted(by_url[url])
                        and prior["expected"] == expected and timedelta(0) <= age <= timedelta(hours=12)
                        and re.fullmatch("[a-f0-9]{64}", prior["sha256"])
                        and prior.get("urlSha256") == key
                        and valid_copy(cache, prior["sha256"], prior["size"])):
                    return prior
            except (KeyError, OSError, TypeError, ValueError):
                pass  # A torn or obsolete checkpoint must be read again.
        result = dict(inspect(url), urlSha256=key)
        if target:
            with NamedTemporaryFile(dir=resume, delete=False, mode="w", encoding="utf-8") as tmp:
                json.dump(result, tmp)
            Path(tmp.name).replace(target)
        if checkpoint is not None:
            checkpoint(result)
        return result

    with ThreadPoolExecutor(max_workers=workers) as pool:
        rows = list(pool.map(check_one, sorted(by_url)))
    result = summarize(catalog["version"], rows)
    result["sourceCount"] = len({s["id"] for s in catalog["sources"]})
    return result


def summarize(version, rows):
    return dict(version=1, catalogVersion=version, sourceCount=sum(len(r["ids"]) for r in rows),
                documentCount=len(rows), statusCounts=dict(Counter(r["state"] for r in rows)),
                documentsWithCodeHits=sum(bool(r.get("codeHits")) for r in rows),
                approved=False, updatesCatalog=False, documents=rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache", type=Path, help="Optional private, non-published copies named by SHA-256")
    parser.add_argument("--workers", type=int, choices=range(1, 6), default=2)
    parser.add_argument("--resume", type=Path, help="Private session directory for this catalog and run")
    parser.add_argument("--include-evidence", action="store_true", help="Also read the public review evidence links")
    parser.add_argument("--compare", type=Path, help="Prior URL-digest report, no approval or renewal")
    args = parser.parse_args()
    if args.cache:
        args.cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    original = (ROOT / "data" / "classification-catalog.json").read_bytes()
    digest = sha256(original).hexdigest()
    catalog = json.loads(original)
    session = digest
    if args.include_evidence:
        reviews = (ROOT / "data" / "classification-reviews.json").read_bytes()
        catalog = with_review_evidence(catalog, json.loads(reviews))
        session = sha256(original + reviews).hexdigest()
    report = audit(catalog, download_document, args.workers, args.cache,
                   resume=args.resume / session if args.resume else None)
    if args.include_evidence:
        report["reviewsSha256"] = sha256(reviews).hexdigest()
    if args.compare:
        report["comparison"] = compare_documents(report, json.loads(args.compare.read_bytes()))
    report["catalogSha256"] = digest
    print(json.dumps(report, ensure_ascii=False, indent=2))
