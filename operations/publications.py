"""Searchable official code editions with explicit destination and observation evidence."""

from collections import defaultdict
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
from subprocess import DEVNULL, SubprocessError, run
from tempfile import TemporaryDirectory
from zipfile import BadZipFile
from .chapter_publications import GROUPS, group_documents, read_group
from .feeds import (
    WATCH,
    confirm_cached_lines,
    download,
    download_document,
    freshness,
    install_lines,
    newer_publication_exists,
)
from .published_rows import parse_rows
from .store import ROOT, require, sha, transaction

# Only this reviewed mapping selects parsers. The registry supplies official URLs
# and customs territories. Numeric columns in these editions are never quotes.
EDITIONS = {
    "KR": ("kr_kcs_annual_rates_2026", "kr"),
    "MX": ("mx_snice_ligie_20261014", "mx"),
    "EUTERR": ("eu_cct_2026_customs_territories", "eu"),
    "EAC": ("eac_cet_june_2025_rra", "dot8"),
    "ECOWAS": ("ecowas_tec_nomenclature_ci", "dot10"),
    "UEMOA": ("uemoa_tec_2022", "dot10"),
    "GCC": ("gcc_common_tariff_2022_pdf", "gcc"),
    "SACU": ("sacu_sars_common_external_tariff", "sacu"),
    "SAC": ("sieca_sac_v6", "sac"),
    "CV": ("cv_dnre_pauta_2026", "cv"),
    "FM": ("fm_dofa_customs_tariff_hs2017", "fm"),
    "BR": ("br_mdic_gecex_272", "br"),
    "CL": ("cl_aduanas_arancel", "cl"),
    "NG": ("ng_ncs_cet_workbook", "ng"),
    "HK": ("hk_censtatd_hkhs_2026", "hk"),
    "UY": ("uy_mef_anv_202502", "uy"),
    "PF": ("pf_customs_tariff_2026_03_xlsx", "pf"),
    "CHLI": ("ch_li_edec_tariff_master_data", "ch"),
    "NZ": ("nz_customs_cusmod_tariff", "nz"),
    "NC": ("nc_customs_tariff_json", "nc"),
    "BZ": ("bz_customs_first_schedule_001", "group-bz"),
    "WS": ("ws_customs_tariff_1_10", "group-ws"),
    "EAEU": ("eaeu_common_external_tariff_eaeu_01", "group-eaeu"),
    "ST": ("st_pauta_2023_chapter_01", "group-st"),
    "BD": ("bd_nbr_first_schedule_01", "group-bd"),
    "AZ": ("az_decision_500_tariff", "az"),
    "CO": ("co_dian_decreto_1881", "co"),
    "LK": ("lk_customs_import_tariff_2026_11_03", "lk"),
    "IS": ("is_import_tariff_keys_20261001", "is"),
    "LY": ("ly_tariff_2022_pdf", "ly"),
    "MM": ("mm_customs_tariff_2022", "mm"),
    "AL": ("al_tariff_2026", "spaced8"),
    "AW": ("aw_customs_tarief_202308", "dot44"),
    "MU": ("mu_mra_integrated_tariff_2026", "dot8"),
    "VC": ("vc_customs_tariff_classification", "split11"),
    "XK": ("xk_tarik_2026", "splitxk"),
    "ZW": ("zw_zimra_tariff_si203_2022", "dot8"),
    "AI": ("ai_customs_hs2017_tariff", "split8"),
    "AR": ("ar_arca_ncm_decreto557_anexo1", "dot8"),
    "BJ": ("bj_douanes_tariff_sh2022", "dot10"),
    "BM": ("bm_customs_tariff_first_schedule_2026", "dot43"),
    "BN": ("bn_rced_bdttc_2022", "dot8"),
    "BT": ("bt_drc_trade_tariff_2022_amended_2026", "dot8"),
    "CK": ("ck_customs_tariff_hs2022_2025", "dot8"),
    "CW": ("cw_douane_tarief_2017", "dot44"),
    "EC": ("ec_comex_002_2023", "dot10"),
    "FJ": ("fj_frcs_hs_2026_27_budget", "dot8"),
    "GY": ("gy_gra_hs2017_reference", "split10"),
    "HT": ("ht_agd_tarif_ndp_hs2022", "split8"),
    "JM": ("jm_jca_integrated_tariff_20261030", "plain10"),
    "LC": ("lc_customs_order_151_2025", "split10"),
    "LR": ("lr_lra_tariff_2019", "dot10"),
    "MG": ("mg_douanes_2026_lfr", "split8"),
    "ML": ("ml_douanes_tec_2023", "dot10"),
    "MS": ("ms_customs_first_schedule_2021", "mixed8"),
    "MW": ("mw_customs_excise_hs2022", "dot8"),
    "MY": ("my_customs_duties_order_pua384", "splitmy"),
    "PE": ("pe_sunat_arancel_2022", "dot10"),
    "PG": ("pg_customs_tariff_hs2022", "dot8"),
    "PK": ("pk_fbr_first_schedule_2026_27", "dot44"),
    "PW": ("pw_customs_tariff_hs2022", "dot8"),
    "RS": ("rs_tariff_2026_consolidated", "spaced10"),
    "SB": ("sb_customs_first_schedule_hs2022_gazette", "dot44"),
    "SC": ("sc_tariff_si_113_2022", "dot44"),
    "SG": ("sg_customs_duties_order_gazettes_sg_s483_2022", "dot8"),
    "SO": ("so_finance_customs_tariff_2022", "spaced8"),
    "TG": ("tg_otr_tariff_2025", "dot10"),
    "VU": ("vu_customs_tariff_hs2022_v4", "dot8"),
}
REGISTRY = {r["id"]: r for r in json.loads((ROOT / "data/official-tariff-sources.json").read_bytes())}
OFFICIAL_COPIES = {
    "eac_cet_june_2025_rra": (
        "https://www.eac.int/documents?controller=download&file=45388100-f05b-4615-b2f8-dc9abfe2e9b7"
        "&name=CET+2022+VERSION+updated+June+2025.pdf&task=download.file"
    ),
}


def observations(source, ledger, now):
    verified = defaultdict(dict)
    for dest in source["countries"]:
        row = ledger["countries"].get(dest, {})
        if row.get("result") == "incomplete":
            docs, stamp = row.get("partialDocuments", []), row.get("attemptedAt")
        elif row.get("result") in ("baseline", "changed", "unchanged") and not row.get("failures"):
            docs, stamp = row.get("documents", []), row.get("observedAt")
        else:
            continue
        if not stamp or not freshness({"checked": stamp, "error": None}, now):
            continue
        for doc in docs:
            if doc.get("kind") == "base_schedule" and doc["url"] == source["url"]:
                verified[doc["sha256"]][dest] = stamp
    require(len(verified) == 1, "no fresh matching original or conflicting publication hashes")
    return next(iter(verified.items()))


def read_original(source, file_hash, originals):
    if originals:
        raw = (Path(originals) / (source["id"] + "." + source["format"])).read_bytes()
    elif source.get("rangeRecovery"):
        # Use the watcher's bounded, ETag-checked range reader for these registered PDFs.
        with TemporaryDirectory() as directory:
            path = Path(directory) / sha(file_hash)
            run(
                [
                    "node", str(ROOT / "scripts" / "acquire-tariff-sources.ts"),
                    "--sources", source["countries"][0], "--source-ids", source["id"],
                    "--output", directory, "--timeout-ms", "25000",
                ],
                check=True, stdout=DEVNULL, timeout=360,
            )
            require(path.is_file(), "official publication hash differs from observation")
            raw = path.read_bytes()
    else:
        raw = download_document(source["url"], 128 * 1024 * 1024)
    require(sha256(raw).hexdigest() == file_hash, "official publication hash differs from observation")
    return raw


def index_publication(db, feed, ledger, originals=None):
    require(feed.startswith("PUB-") and feed[4:] in EDITIONS, "unknown tariff edition")
    source_id, profile = EDITIONS[feed[4:]]
    source = REGISTRY[source_id]
    retrieved_url = source["url"]
    ledger = ledger if ledger is not None else json.loads(download(WATCH, 10 * 1024 * 1024))
    now = datetime.now(timezone.utc)
    docs = None
    if profile in GROUPS:
        docs, members, file_hash = group_documents(profile, ledger, now)
    else:
        file_hash, members = observations(source, ledger, now)
    # One older observation cannot roll back newer membership for the entire feed.
    stamp = max(members.values())
    old = db.execute("SELECT hash,checked FROM feeds WHERE id=?", (feed,)).fetchone()
    rows = None
    if not old or old[0] != file_hash or (profile in ("nz", "ch") and old[1][:10] != stamp[:10]):
        if docs is not None:
            rows = read_group(docs, profile, originals)
        else:
            try:
                raw = read_original(source, file_hash, originals)
            except OSError:
                if originals or source_id not in OFFICIAL_COPIES:
                    raise
                retrieved_url = OFFICIAL_COPIES[source_id]
                raw = read_original({**source, "url": retrieved_url}, file_hash, None)
            if profile == "eu":
                from .national import eu_lines

                rows = eu_lines(raw, stamp[:4])
            else:
                rows = parse_rows(raw, profile, stamp[:10])
    with transaction(db):
        if newer_publication_exists(db, feed, stamp):
            return db.execute("SELECT count(*) FROM tariffs WHERE feed=?", (feed,)).fetchone()[0]
        current = db.execute("SELECT hash FROM feeds WHERE id=?", (feed,)).fetchone()
        if rows is None:
            require(current and current[0] == file_hash, "publication changed during refresh")
            count = confirm_cached_lines(db, feed, stamp)
        else:
            count = install_lines(db, feed, "@", retrieved_url, file_hash, rows, stamp)
        db.execute("DELETE FROM publication_members WHERE feed=?", (feed,))
        db.executemany(
            "INSERT INTO publication_members VALUES(?,?,?)", [(feed, c, t) for c, t in members.items()]
        )
    return count


def index_batch(db, names, ledger, originals=None):
    result = {}
    for name in dict.fromkeys(names):
        feed = "PUB-" + name
        try:
            result[name] = {"lines": index_publication(db, feed, ledger, originals)}
        except (ValueError, KeyError, OSError, RuntimeError, SubprocessError, BadZipFile) as exc:
            with transaction(db):
                db.execute("UPDATE feeds SET error='refresh_failed' WHERE id=?", (feed,))
            result[name] = {"error": str(exc)[:180]}
    return result
