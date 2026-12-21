"""Replay the document-specific HS6 location checks on the private December 21 snapshots.

Usage from repository root:
python3 scripts/verify-hs-locations.py ../hs-originals > ../p0-locations.json

Requires Python 3.10+, lxml, openpyxl, xlrd, Poppler pdftotext. Row numbers are
one-based. PDF numbers refer to the file, not the printed page. The scanned
Angolan table was inspected visually and is replayed only by exact file digest.
No classifications are authorized or extended here.
"""
import argparse
import hashlib
import io
import json
import re
import subprocess
from pathlib import Path
from zipfile import ZipFile

import openpyxl
import xlrd
from lxml import etree, html

COFFEE = ("090111", "090121", "090122")


def require(predicate, message):
    if not predicate:
        raise ValueError(message)


def member(raw, name):
    with ZipFile(io.BytesIO(raw)) as archive:
        require(archive.getinfo(name).file_size <= 128 * 1024**2, name)
        return archive.read(name)


def word_rows(raw, stop):
    ns = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    with ZipFile(io.BytesIO(raw)) as archive, archive.open("word/document.xml") as f:
        for ix, (_, row) in enumerate(etree.iterparse(f, events=("end",), tag=ns + "tr",
                                                     no_network=True, resolve_entities=False), 1):
            yield ["".join(t.text or "" for t in cell.iter(ns + "t")) for cell in row.iter(ns + "tc")]
            row.clear()
            if ix == stop:
                return


def table(raw, sheet, stop):
    if sheet == "word/document.xml":
        return list(word_rows(raw, stop))
    if sheet == "HTML":
        doc = html.fromstring(raw)
        return [[" ".join(c.text_content().split()) for c in row.xpath("./td")]
                for row in doc.xpath("//tr")[:stop]]
    if sheet.endswith(".xls"):
        ws = xlrd.open_workbook(file_contents=member(raw, sheet)).sheet_by_name("Sheet1")
        return [ws.row_values(n) for n in range(stop)]
    workbook = openpyxl.load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
    try:
        return list(workbook[sheet].iter_rows(max_row=stop, max_col=6, values_only=True))
    finally:
        workbook.close()


def pdf(raw, start, end):
    result = subprocess.run(["pdftotext", "-layout", "-f", str(start), "-l", str(end), "-", "-"],
                            input=raw, capture_output=True, timeout=20, check=True)
    return [page.strip() for page in result.stdout.decode().split("\f")]


def run(cache, manifest):
    docs = {row["id"]: row for row in json.loads(manifest.read_bytes())["records"] if "locations" in row}
    found = {}

    def original(key):
        digest = docs[key]["sha256"]
        require(re.fullmatch("[a-f0-9]{64}", digest), key)
        raw = (cache / digest).read_bytes()
        require(hashlib.sha256(raw).hexdigest() == digest, key)
        return raw

    def record(key, locations):
        require(locations == docs[key]["locations"], key)
        found[key] = dict(sha256=docs[key]["sha256"], locations=locations)

    # Only normalize the specific code column and the documented local conventions.
    # Short text fragments cross-check the selected row, including entries that
    # rely on an international table for the full scope of the domestic subline.
    for key, sheet, col, indices, labels in [
        ("mk-customs-coffee-workbook-2026", "tariff 2026", 0, [1965,1968,1969], ["Not decaf","Not decaf","Decaf"]),
        ("mz-at-customs-workbook-2026-coffee", "Export Worksheet", 4, [571,573,574], ["NÃO DESCA","NÃO DESCA","-- DESCA"]),
        ("br-mdic-tec-coffee-20261111", "Anexo I - TEC", 0, [1087,1092,1093], ["Não desca","Não desca","--Desca"]),
        ("uy-mef-national-coffee-202502", "Hoja1", 0, [1106,1109,1110], ["En grano","Sin desca","Descafeinado"]),
        ("kw-pai-tariff-2022-coffee", "جدول التعرفة 2022", 1, [1552,1555,1556], ["Not decaf","Not decaf","Decaf"]),
        ("mx-snice-fractions-20261014", "FA", 2, [621,629,633], ["Café Veracruz"]*3),
        ("sc-tradeportal-hs2022-coffee-reference", "HS Migration", 1, [877,880,881], ["Not decaf","Not decaf","Decaf"]),
        ("tr-tgtc-2026-coffee", "2026 TGTC/2026 TGTC/09 fasıl 2025.xls", 0, [10,13,14], ["alınmamış","alınmamış","alınmış"]),
        ("ge-order21-2024-hs2022-coffee", "word/document.xml", 0, [2087,2090,2091], ["კოფეინით","კოფეინით","გარეშე"]),
        ("md-statistics-hs2022-combined-nomenclature", "word/document.xml", 0, [2090,2093,2094], ["Nedecaf","Nedecaf","Decaf"]),
        ("co-dian-decree1881-coffee", "HTML", 0, [1049,1054,1057], ["Sin desca","Sin desca","Desca"]),
        ("nl-official-gazette-hs2017-coffee-bq-sx-reference", "HTML", 1, [764,767,768], ["Not decaf","Not decaf","Decaf"]),
    ]:
        rows = table(original(key), sheet, max(indices))
        locations = {}
        for code, ix, label in zip(COFFEE, indices, labels):
            require(len(rows) >= ix and len(rows[ix-1]) > col, (key, ix))
            row = rows[ix-1]
            token = str(row[col]).strip()
            norm = re.sub(r"[.\s]", "", token)
            if sheet == "tariff 2026":
                norm = norm.replace("o", "0")
            if sheet == "HS Migration":
                norm = norm.zfill(6)
            require(re.fullmatch(code + r"[0-9]{0,6}", norm) and label in " ".join(map(str, row)), (key,ix))
            locations[code] = f"{sheet} row {ix} ({token})"
        record(key, locations)

    for key, filename, p, entries in [
        ("mv-wto-hs2017-citrus", "1525-02-en.pdf", 2, ["Mandarins","Clementines","Grapefruit"]),
        ("mn-wto-hs2017-citrus", "1546-02-en.pdf", 2, ["Mandarins","Clementines","Grapefruit"]),
        ("tj-wto-hs2017-citrus", "1549-02-en.pdf", 2, ["Mandarins","Clementines","Grapefruit"]),
        ("af-wto-hs2022-fresh-mushrooms", "1808-02-EN-en.pdf", 4, ["Boletus","Cantharellus","Shiitake"]),
    ]:
        page = pdf(member(original(key), filename), p, p)[0]
        locations = {}
        for code, label in zip(sorted(docs[key]["locations"]), entries):
            prefix = re.escape(code[:4] + "." + code[4:])
            require(re.search(r"^\s*" + prefix + r"\.0+\s+.*" + label, page, re.M), (key,code))
            locations[code] = f"{filename} p.{p} ({label})"
        record(key, locations)

    for key, p, header, tokens, hints in [
        ("np-customs-coffee-2083-84",47, "०९.०१", ["०९०१.११.००","०९०१.२१.००","०९०१.२२.००"], ["नछु","नछु"," छ"]),
        ("id-mof-hs2022-coffee-base",260,"09.01",["0901.11","0901.21","0901.22"],["Not decaf","Not decaf","Decaf"]),
        ("ch-bazg-general-tariff-20250301",73,"0901.",["1100","2100","2200"],["non décaf","non décaf","- - décaf"]),
        ("rs-customs-coffee-consolidated-2026",220,"0901",["0901 11 00 00","0901 21 00 00","0901 22 00 00"],["Not decaf","Not decaf","Decaf"]),
        ("hk-censtatd-alpha-list-2026",187,"咖啡",["09011100","09012100","09012200"],["未烘焙—未除去","已烘焙—未除去","已烘焙—已除去"]),
        ("mo-dsec-ncem-hs2022-coffee",79,"0901",["11 00","21 00","22 00"],["Not decaf","Not decaf","Descafeinado"]),
        ("om-gazette-hs2022-own-schedule-annex2b",668,"HS 8",["09011100","09012100","09012200"],["Not decaf","Not decaf","Decaf"]),
        ("no-tolletaten-coffee-tariff-2026",92,"09.01",[".1100",".2100",".2200"],["koffeinholdig","koffeinholdig","koffeinfri"]),
    ]:
        pages = pdf(original(key), p, p + int(key.startswith("id-")))
        require(header in pages[0], key)
        locations = {}
        for i, (code, token, hint) in enumerate(zip(COFFEE, tokens, hints)):
            offset = int(key.startswith("id-") and i > 0)
            require(any(token in line and hint in line for line in pages[offset].splitlines()), (key,code))
            locations[code] = f"PDF p.{p+offset} ({header}, {token})"
        record(key, locations)

    key = "ao-tariff-coffee-hs2022-2024"
    # Scanned page, no text layer. The visual review only applies to this exact file.
    require(hashlib.sha256(original(key)).hexdigest() ==
            "cc432fc213790c7d1d8d0a5134d366d6b2dec0157bd661c54fdbea125961b470", key)
    record(key, {k:f"PDF p.92, printed p.196, 0901.{k[4:]}.00 (visual)" for k in COFFEE})

    key = "ng-ncs-cet-coffee-2026"
    records = json.loads(original(key))["data"]
    locations = {}
    for code, index, label in zip(COFFEE, [574,607,609], ["Not decaffeinated, non roasted",
                                 "Uncrushed, Not decaffeinated, roasted", "Uncrushed, decaffeinated, roasted"]):
        row = records[index]
        require(row["code"].startswith(code) and label in row["title"], code)
        locations[code] = f'JSON data[{index}] ({row["code"]})'
    record(key, locations)
    key = "la-moci-ahtn2022-coffee"
    root = json.loads(original(key))
    locations = {}
    for code, parent, label in zip(COFFEE, ["not roasted","Coffee, roasted","Coffee, roasted"],
                                    ["Not decaf","Not decaf","- - Decaf"]):
        node = root
        for part in ["09","0901",code[:5],code]:
            node, = [t for t in node["children"] if t["id"] == part and t["country_code"] == "LA"]
            if len(part) == 5:
                require(parent in node["text"], part)
        require(label in node["text"], code)
        locations[code] = f"JSON 09 / 0901 / {code[:5]} / {code}"
    record(key, locations)
    require(set(found) == set(docs), "location coverage")
    return found


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("--manifest", type=Path, default=Path("monitoring/classification-p0.json"))
    options = parser.parse_args()
    print(json.dumps(run(options.cache, options.manifest), indent=2, ensure_ascii=False, sort_keys=True))
