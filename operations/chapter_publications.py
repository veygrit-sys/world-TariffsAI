"""Assemble countries' multi-volume editions only when every scheduled original is observed."""

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from .published_rows import pdf_rows, format_rows
from .store import digest, require

GROUPS = {
    "group-bz": ("bz_customs_first_schedule", "splitmy"),
    "group-ws": ("ws_customs_tariff_hs2017", "dot44"),
    "group-bd": ("bd_nbr_first_schedule", "dot8"),
    "group-eaeu": ("eaeu_common_external_tariff", "eaeu"),
    "group-st": ("st_pauta_2023", "dot10"),
}


def group_documents(profile, ledger, now):
    from .publications import REGISTRY, observations

    group, _ = GROUPS[profile]
    sources = sorted(
        (
            s
            for s in REGISTRY.values()
            if s.get("group") == group and s.get("role", "base_schedule") == "base_schedule"
        ),
        key=lambda s: s["id"],
    )
    docs, members = [], None
    for source in sources:
        h, checked = observations(source, ledger, now)
        docs.append((source, h))
        members = (
            checked
            if members is None
            else {c: min(t, checked[c]) for c, t in members.items() if c in checked}
        )
    require(members and len(docs) >= 12, "incomplete official chapter set")
    return docs, members, digest([(s["url"], h) for s, h in docs])


def read_group(docs, profile, originals):
    from .publications import read_original

    _, layout = GROUPS[profile]

    def extract(part):
        source, h = part
        return source, pdf_rows(read_original(source, h, originals), layout)

    rows = defaultdict(list)
    with ThreadPoolExecutor(max_workers=4) as pool:
        for source, entries in pool.map(extract, docs):
            for code, variants in entries.items():
                rows[code].extend((label, {**loc, "file": source["url"]}) for label, loc in variants)
    return format_rows(rows)
