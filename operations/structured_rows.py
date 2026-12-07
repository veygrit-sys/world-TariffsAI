"""Official administrative code files with explicit layout and validity checks."""

from collections import defaultdict
from datetime import datetime
from io import BytesIO, TextIOWrapper
import csv
import json
import re
import tarfile
import xml.etree.ElementTree as ET
from zipfile import ZipFile
from .published_rows import add, digits, pdf_rows


def structured_rows(raw, profile, asof):
    rows = defaultdict(list)
    if profile == "nc":
        for line, record in enumerate(json.loads(raw), 1):
            item = digits(record["codification_statistique"], 8)
            if item:
                add(rows, item, "Codification statistique " + item, {"record": line})
    elif profile == "is":
        with ZipFile(BytesIO(raw)) as z:
            names = [n for n in z.namelist() if re.fullmatch(r"TollskIP[0-9]{8}\.txt", n)]
            if len(names) != 1 or z.getinfo(names[0]).file_size > 48 * 1024 * 1024:
                raise ValueError("unrecognized Iceland tariff key file")
            with z.open(names[0]) as src:
                for line, rec in enumerate(src, 1):
                    match = re.match(rb"^1([0-9]{8})[A-Z]", rec)
                    if match:
                        item = match[1].decode("ascii")
                        add(rows, item, "Tollskrárnúmer " + item, {"file": names[0], "row": line})
    elif profile == "lk":
        with ZipFile(BytesIO(raw)) as z:
            chapters = [
                (info, re.search(r"Chap(?:ter)?[_ ]?([0-9]{1,2})\.pdf$", info.filename, re.I))
                for info in z.infolist()
            ]
            chapters = [(info, m[1].zfill(2)) for info, m in chapters if m]
            if len(chapters) < 90 or sum(info.file_size for info, _ in chapters) > 128 * 1024 * 1024:
                raise ValueError("incomplete Sri Lanka tariff guide")
            for info, chapter in chapters:
                for item, variants in pdf_rows(z.read(info), "lk").items():
                    if item[:2] == chapter:
                        rows[item].extend(
                            (label, {**loc, "file": info.filename.rsplit("/", 1)[-1]})
                            for label, loc in variants
                        )
    elif profile == "ch":
        with ZipFile(BytesIO(raw)) as z:
            filename = "edecTariffMasterData_1_0.xml"
            if z.getinfo(filename).file_size > 90 * 1024 * 1024:
                raise ValueError("unexpected official e-dec XML size")
            with z.open(filename) as xml:
                for _, elem in ET.iterparse(xml, events=("end",)):
                    if elem.tag == "commodityCode":
                        a = elem.attrib
                        if a["validForImport"] == "true" and a["validFrom"] <= asof <= a["validTo"]:
                            item = digits(a["value"], 8)
                            add(
                                rows,
                                item,
                                "e-dec " + a["value"],
                                {"code": a["value"], "from": a["validFrom"], "through": a["validTo"]},
                            )
                    elem.clear()
    elif profile == "nz":
        with tarfile.open(fileobj=BytesIO(raw), mode="r|gz") as archive:
            for member in archive:
                if member.name != "Tariff_Details.csv":
                    continue
                if not member.isfile() or member.size > 65 * 1024 * 1024:
                    raise ValueError("unexpected CusMod tariff file")
                with TextIOWrapper(
                    BytesIO(archive.extractfile(member).read(member.size)), encoding="cp1252", newline=""
                ) as stream:
                    for pos, rec in enumerate(csv.DictReader(stream, delimiter="~"), 2):
                        levels = [rec["Tic Tariff Level " + str(n)].strip() for n in range(1, 6)]
                        if not all(re.fullmatch(r"[0-9]{2}", x) for x in levels):
                            continue
                        start = (
                            datetime.strptime(rec["Tic Start Date"].strip(), "%b %d %Y %I:%M%p")
                            .date()
                            .isoformat()
                        )
                        expiry = rec["Tic Expiry Date"].strip()
                        end = (
                            datetime.strptime(expiry, "%b %d %Y %I:%M%p").date().isoformat()
                            if expiry
                            else None
                        )
                        if start <= asof and (not end or asof <= end):
                            add(
                                rows,
                                "".join(levels),
                                rec["Tic Tariff Description"],
                                {"file": member.name, "row": pos, "from": start, "through": end},
                            )
                break
    return rows
