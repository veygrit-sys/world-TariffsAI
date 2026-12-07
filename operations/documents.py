"""Read supplier documents locally. Preserve their fingerprint for review and handoff."""

import hashlib
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from .store import require, token


def run_tool(args, limit=35):
    binary = shutil.which(args[0], path=os.defpath) or shutil.which(args[0])
    require(binary, "document reader unavailable: " + args[0])
    result = subprocess.run(
        [binary, *args[1:]], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=limit, check=True
    )
    require(len(result.stdout) <= 2 * 1024 * 1024, "document text too large")
    return result.stdout.decode("utf-8", "replace")


def extract(path, doc_id, kind, languages="eng"):
    token(doc_id)
    require(
        kind in ("invoice", "bill_of_lading", "packing_list")
        and re.fullmatch(r"[a-z]{3}(?:\+[a-z]{3}){0,3}", languages),
        "invalid document options",
    )
    file = Path(path).resolve(strict=True)
    require(file.is_file() and 0 < file.stat().st_size <= 16 * 1024 * 1024, "invalid document size")
    data = file.read_bytes()
    pages, method = 1, "ocr"
    with tempfile.TemporaryDirectory() as temp:
        if data.startswith(b"%PDF"):
            count = re.search(r"^Pages:\s+(\d+)", run_tool(["pdfinfo", str(file)]), re.M)
            require(count and 1 <= int(count[1]) <= 20, "unsupported PDF page count")
            pages = int(count[1])
            texts = []
            used_ocr = False
            for page in range(1, pages + 1):
                s = str(page)
                txt = run_tool(["pdftotext", "-layout", "-f", s, "-l", s, str(file), "-"])
                if len(re.sub(r"\s", "", txt)) < 20:
                    dest = str(Path(temp) / "page")
                    run_tool(
                        ["pdftoppm", "-f", s, "-l", s, "-scale-to", "2300", "-singlefile", "-png", str(file), dest]
                    )
                    txt = run_tool(["tesseract", dest + ".png", "stdout", "-l", languages])
                    used_ocr = True
                texts.append(txt)
            raw = "\n".join(texts)
            method = "ocr" if used_ocr else "pdf_text"
        else:
            require(
                data.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff", b"II*\x00", b"MM\x00*")),
                "unsupported image format",
            )
            raw = run_tool(["tesseract", str(file), "stdout", "-l", languages])
    require(bool(raw.strip()), "no readable text")
    fields = {}
    patterns = {
        "number": r"(?:invoice\s*(?:no\.?|number|#)|bill of lading\s*(?:no\.?|#))\s*[:#]?\s*([a-z0-9][\w./-]+)",
        "date": r"\b(\d{4}[-/]\d{2}[-/]\d{2})\b",
        "currency": r"\b(USD|JPY|EUR|GBP|CNY|CAD|AUD|CHF)\b",
        "total": r"(?m)^\s*(?:grand\s+total|invoice\s+total|total\s+amount|total)\s*[: ]*(?:[A-Z]{3}\s*)?([\d,]+(?:\.\d{1,4})?)\s*$",
    }
    for k, pattern in patterns.items():
        match = re.search(pattern, raw, re.I)
        if match:
            fields[k] = match[1].upper() if k == "currency" else match[1]
    candidates = []
    for line in raw.splitlines():
        m = re.fullmatch(r"\s*(.{2,180}?)\s{2,}([1-9]\d*)\s+(\d[\d,.]*)\s+(\d[\d,.]*)\s*", line)
        if m and not re.search(r"total|subtotal", m[1], re.I):
            candidates.append(
                dict(zip(("description", "quantityText", "unitPriceText", "amountText"), m.groups()))
            )
    return {
        "fact": {
            "kind": "document",
            "id": doc_id,
            "revision": 1,
            "type": kind,
            "sha256": hashlib.sha256(data).hexdigest(),
            "fields": fields,
            "method": method,
            "pages": pages,
            **({"lineCandidates": candidates[:500]} if candidates else {}),
        },
        "text": raw,
        "review": "compare_with_original",
    }
