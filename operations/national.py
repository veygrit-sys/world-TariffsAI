"""National tariff line indexing from the same official originals as the 248-destination watcher."""

from concurrent.futures import ThreadPoolExecutor
import csv
from datetime import datetime, timezone
from hashlib import sha256
from html import unescape
from html.parser import HTMLParser
import io
import json
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import urljoin
from urllib.error import HTTPError
from urllib.request import Request
from .feeds import WATCH, confirm_cached_lines, download, download_document, freshness, install_lines, read_http
from .store import EU, digest, require, utc


class JapanTable(HTMLParser):
    def __init__(self):
        super().__init__()
        self.cells = []
        self.cell = None
        self.rows = []

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.cells = []
        elif tag in ("td", "th"):
            self.cell = [dict(attrs).get("class", ""), ""]

    def handle_data(self, s):
        if self.cell is not None:
            self.cell[1] += s

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.cell is not None:
            self.cells.append(self.cell)
            self.cell = None
        elif tag == "tr" and self.cells and "CSTNO" in self.cells[0][0]:
            self.rows.append(self.cells)


def jp_lines(raw, chapter):
    parser = JapanTable()
    parser.feed(raw.decode("cp932", errors="strict"))
    hs, heading, subheading = "", "", ""
    rows = {}
    for row in parser.rows:
        require(
            len(row) >= 8 and "HSCODE" in row[1][0] and "ITEM_NAME" in row[2][0],
            "unrecognized Japanese tariff columns",
        )
        first, extension, label = [" ".join(v[1].split()) for v in row[:3]]
        first = first.replace(".", "")
        if len(first) == 4 and first.isdigit():
            heading, subheading, hs = label, "", ""
        elif len(first) == 6 and first.isdigit():
            hs, subheading = first, label
        if re.fullmatch(r"\d{3}", extension) and hs:
            require(hs.startswith(chapter), "Japanese tariff chapter mismatch")
            national = hs + extension
            tax = {
                key: " ".join(cell[1].split()) or None
                for key, cell in zip(("general", "temporary", "wto", "gsp", "ldc"), row[3:8], strict=True)
            }
            path = " / ".join(dict.fromkeys(v for v in (heading, subheading, label) if v))
            rows.setdefault(national, []).append([path, tax])
    require(rows, "empty Japanese tariff chapter")
    return [(c, " | ".join(v[0] for v in entries), [v[1] for v in entries]) for c, entries in rows.items()]


def cn_lines(raw):
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "schedule.pdf"
        path.write_bytes(raw)
        result = subprocess.run(
            ["pdftotext", "-layout", str(path), "-"], capture_output=True, timeout=160, check=True
        )
    text = result.stdout.decode("utf8").replace("\x00", "")
    rows = {}
    for page, content in enumerate(text.split("\f"), 1):
        # Only the annual import schedule has both of these headings.
        if not all(key in content for key in ("最惠国税率", "普通税率")):
            continue
        for line in content.splitlines():
            m = re.match(r"^\s*\d{1,5}\s+(\d{4})\.(\d{4})\s+(.+)$", line)
            if not m:
                continue
            tail = m[3].strip()
            label = re.split(r"\s{2,}", tail, maxsplit=1)[0]
            item = m[1] + m[2]
            if label:
                rows.setdefault(item, []).append({"label": label, "page": page, "printedRow": line.strip()})
    require(len(rows) > 1000, "unrecognized Chinese annual import schedule")
    return [(c, " | ".join(v["label"] for v in entries), entries) for c, entries in rows.items()]


def gb_codes(raw, asof):
    rows = {}
    for rec in csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))):
        item = rec["commodity__code"]
        start, end = rec["commodity__validity_start"], rec["commodity__validity_end"]
        if start > asof or (end not in ("", "#NA") and end < asof):
            continue
        if rec["commodity__suffix"] != "80" or not re.fullmatch(r"\d{10}", item):
            continue
        label = " ".join(unescape(re.sub(r"<[^>]+>", " ", rec["commodity__description"])).split())
        rows.setdefault(item, []).append(
            {
                "description": label,
                "from": rec["commodity__validity_start"],
                "through": rec["commodity__validity_end"],
            }
        )
    require(len(rows) > 1000, "incomplete UK nomenclature")
    return [
        (c, " / ".join(dict.fromkeys(v["description"] for v in entries)), entries) for c, entries in rows.items()
    ]


def eu_lines(raw, year):
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "cn.pdf"
        path.write_bytes(raw)
        result = subprocess.run(
            ["pdftotext", "-layout", str(path), "-"], capture_output=True, timeout=160, check=True
        )
    pages = result.stdout.decode("utf8").split("\f")
    require("1 de enero de " + year in " ".join(pages[:3]), "EU annual nomenclature edition requires review")
    start = next((i for i, p in enumerate(pages) if re.search(r"^\s*SEGUNDA PARTE\s*$", p, re.M)), None)
    end = next((i for i, p in enumerate(pages) if re.search(r"^\s*TERCERA PARTE\s*$", p, re.M)), None)
    require(start is not None and end is not None and start < end, "EU schedule annex boundaries missing")
    rows = {}
    for page, content in enumerate(pages[start:end], start + 1):
        if "Designación de la mercancía" not in content or "Tipo del derecho" not in content:
            continue
        lines = content.splitlines()
        for i, line in enumerate(lines):
            m = re.match(r"^\s*(\d{4}) (\d{2}) (\d{2})\s{2,}(.+)", line)
            if not m:
                continue
            item = "".join(m.groups()[:3])
            label = re.split(r"(?:\s*\.\s*){3,}|\s{3,}", m[4].strip(), maxsplit=1)[0].strip(" –-")
            printed = [line.strip()]
            for tail in lines[i + 1 : i + 6]:
                if not tail.strip() or len(tail) - len(tail.lstrip()) < 70:
                    break
                printed.append(tail.strip())
            rows.setdefault(item, []).append({"label": label, "page": page, "printedRow": " ".join(printed)})
    require(len(rows) > 5000, "unrecognized EU combined nomenclature")
    return [(c, " / ".join(dict.fromkeys(v["label"] for v in entries)), entries) for c, entries in rows.items()]


def refresh_national(db, feed, ledger):
    if feed == "GB-NOMENCLATURE":
        base = "https://data.api.trade.gov.uk/v1/datasets/uk-tariff-2021-01-01/versions/"
        suffix = "/tables/commodities-report/data?format=csv&download"
        latest = base + "latest" + suffix
        # Permit only the catalogue's same-host redirect to an immutable numbered edition.
        for method in ("HEAD", "GET"):
            request = Request(latest, method=method, headers={"User-Agent": "Veygrit-Customs/1"})
            try:
                target = read_http(request, lambda reply: reply.geturl(), timeout=20)
            except HTTPError as err:
                with err:
                    if method == "HEAD" and err.code in (405, 501):
                        continue
                    if err.code not in (301, 302, 303, 307, 308):
                        raise
                    target = urljoin(latest, err.headers.get("Location", ""))
            break
        require(
            re.fullmatch(re.escape(base) + r"v[0-9]+(?:\.[0-9]+){1,4}" + re.escape(suffix), target),
            "unrecognized UK dataset edition",
        )
        stamp = utc()
        prev = db.execute("SELECT url,checked FROM feeds WHERE id=?", (feed,)).fetchone()
        if prev and prev["url"] == target and prev["checked"][:10] == stamp[:10]:
            return confirm_cached_lines(db, feed, stamp)
        raw = download_document(target)
        return install_lines(db, feed, "GB", target, sha256(raw).hexdigest(), gb_codes(raw, stamp[:10]), stamp)
    ledger = ledger if ledger is not None else json.loads(download(WATCH, 10 * 1024 * 1024))
    c = feed[:2]
    if feed == "EU-CN":
        sources = []
        for member in sorted(EU):
            row = ledger["countries"][member]
            if (
                row["result"] in ("baseline", "unchanged", "changed")
                and not row["failures"]
                and freshness({"error": None, "checked": row["observedAt"]}, datetime.now(timezone.utc), 36)
            ):
                sources.extend(
                    (doc, row["observedAt"])
                    for doc in row["documents"]
                    if doc["kind"] == "base_schedule"
                    and re.fullmatch(r"https://www\.boe\.es/doue/\d{4}/\d+/L[0-9-]+\.pdf", doc["url"])
                )
        require(
            sources and len({(d["url"], d["sha256"]) for d, _ in sources}) == 1,
            "EU common schedule unavailable or conflicting",
        )
        asset, stamp = max(sources, key=lambda it: it[1])
        prev = db.execute("SELECT hash,checked FROM feeds WHERE id=?", (feed,)).fetchone()
        if prev and prev[0] == asset["sha256"] and prev["checked"][:4] == stamp[:4]:
            return confirm_cached_lines(db, feed, stamp)
        raw = download_document(asset["url"])
        require(sha256(raw).hexdigest() == asset["sha256"], "EU publication hash mismatch")
        return install_lines(db, feed, "EU", asset["url"], asset["sha256"], eu_lines(raw, stamp[:4]), stamp)
    w = ledger["countries"][c]
    require(
        w["result"] in ("baseline", "unchanged", "changed")
        and not w["failures"]
        and freshness(
            {"error": None, "checked": w["observedAt"]},
            datetime.now(timezone.utc),
            12 if c in ("JP", "CN") else 36,
        ),
        "national observation unavailable",
    )
    if c == "JP":
        docs = [
            v
            for v in w["documents"]
            if v["kind"] == "chapter"
            and re.fullmatch(r"https://www\.customs\.go\.jp/tariff/\d{4}_\d{2}_\d{2}/data/j_\d{2}\.htm", v["url"])
        ]
        if feed == "JP-TARIFF":
            require(
                {v["url"][-6:-4] for v in docs} == {format(i, "02d") for i in range(1, 98) if i != 77},
                "incomplete JP chapter set",
            )
        else:
            docs = [v for v in docs if v["url"][-6:-4] == feed[3:]]
            require(len(docs) == 1, "JP chapter unavailable")
    elif c == "CN":
        docs = [
            v
            for v in w["documents"]
            if v["kind"] == "base_schedule" and re.fullmatch(r"https://gss\.mof\.gov\.cn/[\w./-]+\.pdf", v["url"])
        ]
        require(len(docs) == 1, "CN import schedule missing")
    else:
        raise ValueError("unknown jurisdiction feed")
    identity = digest([(v["url"], v["sha256"]) for v in docs])
    prev = db.execute("SELECT hash,checked FROM feeds WHERE id=?", (feed,)).fetchone()
    if prev and prev[0] == identity:
        return confirm_cached_lines(db, feed, w["observedAt"])

    def parse(v):
        raw = download_document(v["url"], 160 * 1024 * 1024 if c == "CN" else 32 * 1024 * 1024)
        require(sha256(raw).hexdigest() == v["sha256"], "official document changed since observation")
        return jp_lines(raw, v["url"][-6:-4]) if c == "JP" else cn_lines(raw)

    with ThreadPoolExecutor(max_workers=4) as executor:
        lines = [r for group in executor.map(parse, docs) for r in group]
    url = docs[0]["url"] if len(docs) == 1 else docs[0]["url"].rsplit("/data/", 1)[0] + "/index.htm"
    return install_lines(db, feed, c, url, identity, lines, w["observedAt"])
