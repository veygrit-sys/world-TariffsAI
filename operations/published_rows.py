"""Read tariff-code references, retaining the printed row or workbook coordinates."""

from collections import defaultdict
from contextlib import closing
from io import BytesIO
import re
import subprocess

# Format names describe the actual printed code, including punctuation between groups.
PATTERNS = {
    "dot8": r"(\d{4}\.\d{2}\.\d{2})",
    "dot10": r"(\d{4}\.\d{2}\.\d{2}\.\d{2})",
    "dot44": r"(\d{4}\.\d{4})",
    "dot43": r"(\d{4}\.\d{3})",
    "spaced8": r"(\d{4}\s+\d{2}\s+\d{2})",
    "spaced10": r"(\d{4}\s+\d{2}\s+\d{2}\s+\d{2})",
    "split8": r"(\d{4}\.\d{2}\s+\d{2})",
    "split10": r"(\d{4}\.\d{2}\s+\d{2}\s+\d{2})",
    "splitmy": r"(\d{4}\.\d{2}\.\d{2}\s+\d{2})",
    "plain10": r"(\d{10})",
    "mixed8": r"(\d{4}\.\d{2}(?:\.|\s+)\d{2})",
    "split11": r"(\d{6}\s+\d{2}\s+\d{3})",
    "splitxk": r"(\d{4}\s+\d{4}\s+\d{2})",
    "eaeu": r"(\d{4}\s+\d{2}\s+\d{3}\s+\d)",
    "lk": r"(\d{4}\.\d{2}(?:\.\d{2})?)",
    "sacu": r"(\d{4}\.\d{2}(?:\.\d{2})?)\s+\d",
}
SPREADSHEETS = {
    # sheet, code column, label column, digits
    "cv": ("Pauta 2026 SH 2022", 1, 2, 10),
    "fm": ("HS 17 ", 0, 1, 8),
    "br": ("Anexo I - TEC", 0, 1, 8),
    "cl": ("Arancel Ad. 2023", 1, 2, 8),
    "ng": ("Export Worksheet", 0, 1, 10),
    "hk": ("HsItem", 0, 2, 8),
    "uy": ("Hoja1", 0, 1, 10),
}
BIDI = dict.fromkeys([0x200E, 0x200F, *range(0x202A, 0x202F), *range(0x2066, 0x206A)])


def digits(value, width):
    if value is None or isinstance(value, bool):
        return None
    text = re.sub(r"[ .]", "", str(value).strip())
    return text if re.fullmatch(r"[0-9]{%d}" % width, text) else None


def add(rows, item, label, source):
    if item and label and str(label).strip():
        rows[item].append((str(label).strip(), source))


def pdf_rows(raw, profile):
    output = subprocess.run(
        ["pdftotext", "-layout", "-", "-"], input=raw, capture_output=True, check=True, timeout=200
    ).stdout.decode("utf8")
    pages = output.split("\f")
    if profile == "sac":
        end = next((i for i, page in enumerate(pages) if re.search(r"^ +PARTE II\s*$", page, re.M)), None)
        if end is None:
            raise ValueError("missing end of SAC common Part I")
        pages, profile = pages[:end], "dot10"
    if profile == "mm":
        pattern = re.compile(r"^\s*(?:\d{4}\.\d{2}\s+)?(\d{4}\.\d{2}\.\d{2}\s+\d{2})\s+\d\s+(\S.*)$")
    elif profile == "ly":
        pattern = re.compile(r"^\s*(\S.*?)\s+(\d{6}\.\d{2})\s*$")
    elif profile == "gcc":
        pattern = re.compile(r"^\s*(\S.*?)\s+(\d{2}(?:\s+\d{2}){5})\s*$")
    else:
        pattern = re.compile(r"^\s*" + PATTERNS[profile] + r"\s+(\S.*)$")
    rows = defaultdict(list)
    for page, block in enumerate(pages, 1):
        for original in block.translate(BIDI).splitlines():
            match = pattern.match(original)
            if not match:
                continue
            printed, label = (match[2], match[1]) if profile in ("gcc", "ly") else match.groups()
            item = re.sub(r"[.\s]", "", printed)
            if 1 <= int(item[:2]) <= 99 and item[:2] != "77" and any(c.isalpha() for c in label):
                add(rows, item, " ".join(label.split()), {"page": page, "printedRow": original.strip()})
    return rows


def workbook_rows(raw, profile):
    from openpyxl import load_workbook

    rows = defaultdict(list)
    with closing(load_workbook(BytesIO(raw), read_only=True, data_only=True)) as book:
        if profile == "kr":
            sheet = book["2.12"]
            header = next(sheet.values)
            if tuple(header[:3]) != ("품목번호", "관세율구분", "관세율") or header[7:9] != (
                "적용개시일",
                "적용만료일",
            ):
                raise ValueError("KCS sheet header differs")
            # Each code has many alternative rates; the first workbook row locates the
            # code. This reference index publishes no rate or invented Korean label.
            for i, row in enumerate(sheet.values, 1):
                item = digits(row[0], 10)
                if item and item not in rows:
                    add(rows, item, "KCS HSK " + item, {"sheet": sheet.title, "firstRow": i})
        elif profile == "mx":
            for i, row in enumerate(book["FA"].values, 1):
                item = digits(row[2], 8)
                add(rows, item, row[3], {"sheet": "FA", "row": i})
            for i, row in enumerate(book["NICO"].values, 1):
                base = digits(row[3], 8)
                suffix = str(row[4]).strip()
                if base in rows and re.fullmatch(r"\d{1,2}", suffix):
                    add(rows, base + suffix.zfill(2), row[5], {"sheet": "NICO", "row": i, "tariffItem": base})
        else:
            if profile == "pf":
                sheets = [(s, 4, 3, 8) for s in book.sheetnames if re.fullmatch(r"Nomenclature \d{2}", s)]
            else:
                sheets = [SPREADSHEETS[profile]]
            for name, code_column, label_column, width in sheets:
                for i, row in enumerate(book[name].values, 1):
                    if len(row) > max(code_column, label_column):
                        add(
                            rows,
                            digits(row[code_column], width),
                            row[label_column],
                            {"sheet": name, "row": i},
                        )
    return rows


def parse_rows(raw, profile, asof=None):
    if profile in ("az", "co"):
        from .html_publications import html_rows

        rows = html_rows(raw, profile)
    elif profile in ("nc", "ch", "nz", "is", "lk"):
        from .structured_rows import structured_rows

        rows = structured_rows(raw, profile, asof)
    else:
        rows = (workbook_rows if profile in {*SPREADSHEETS, "pf", "mx", "kr"} else pdf_rows)(raw, profile)
    return format_rows(rows)


def format_rows(rows):
    # The two independent sentinels and chapter count detect samples, fragments and
    # layout changes. These checks do not certify completeness or rates.
    if (
        len(rows) < 2000
        or len({c[:2] for c in rows}) < 90
        or not all(any(c.startswith(p) for c in rows) for p in ("010121", "960910"))
    ):
        raise ValueError("publication breadth or tariff code sentinels failed")
    return [
        (c, " | ".join(dict.fromkeys(label for label, _ in records)), [ref for _, ref in records])
        for c, records in rows.items()
    ]
