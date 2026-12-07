"""Build review workpapers from declared, evidenced transactions. No posting or payment."""

from collections import defaultdict


def vat_returns(f, asof):
    sales, spent, groups, exceptions = {}, defaultdict(lambda: [0, 0]), {}, []
    records = sorted(f["vat"].values(), key=lambda v: (v["date"], v["type"] != "sale", v["id"]))
    for v in records:
        if v["date"] > asof:
            continue
        reg = f["registration"].get(v["registration"])
        if not reg or not reg["from"] <= v["date"] <= reg["through"]:
            exceptions.append({"id": v["id"], "reason": "registration_required"})
            continue
        if abs(v["netMinor"] * v["rateBp"] - v["taxMinor"] * 10000) > 10000:
            exceptions.append({"id": v["id"], "reason": "tax_and_rate_mismatch"})
            continue
        sign = 1
        period = v["date"][:7]
        original_period = period
        if v["type"] == "credit":
            orig = sales.get(v["original"])
            if not orig or any(
                v[k] != orig[k] for k in ("order", "country", "currency", "rateBp", "registration")
            ):
                exceptions.append({"id": v["id"], "reason": "original_sale_mismatch"})
                continue
            used = spent[v["original"]]
            if any(used[i] + v[k] > orig[k] for i, k in enumerate(("netMinor", "taxMinor"))):
                exceptions.append({"id": v["id"], "reason": "credit_exceeds_original"})
                continue
            used[0] += v["netMinor"]
            used[1] += v["taxMinor"]
            original_period = orig["date"][:7]
            sign = -1
        else:
            sales[v["id"]] = v
        key = (period, original_period, v["registration"], v["country"], v["rateBp"])
        row = groups.setdefault(
            key,
            {
                "period": period,
                "originalPeriod": original_period,
                "registration": v["registration"],
                "country": v["country"],
                "rateBp": v["rateBp"],
                "currency": "EUR",
                "netMinor": 0,
                "taxMinor": 0,
                "entries": [],
            },
        )
        row["netMinor"] += sign * v["netMinor"]
        row["taxMinor"] += sign * v["taxMinor"]
        row["entries"].append(v["id"])
    return {
        "rows": list(groups.values()),
        "exceptions": exceptions,
        "status": "review_required" if exceptions else "workpaper",
    }


def licenses(f, asof):
    balances = {
        v["id"]: {
            "license": v["id"],
            "remainingUnits": v["maxUnits"],
            "remainingMinor": v["maxMinor"],
            "currency": v["currency"],
            "from": v["from"],
            "through": v["through"],
            "usages": [],
        }
        for v in f["license"].values()
    }
    exceptions = []
    assigned = defaultdict(int)
    for u in sorted(f["usage"].values(), key=lambda r: (r["date"], r["id"])):
        if u["date"] > asof:
            continue
        lic = f["license"].get(u["license"])
        order = f["order"].get(u["order"])
        product = f["product"].get(u["sku"])
        bal = balances.get(u["license"])
        line = next((r for r in order["lines"] if r["sku"] == u["sku"]), None) if order else None
        key = (u["license"], u["order"], u["sku"])
        if (
            not lic
            or not line
            or not product
            or not (
                lic["from"] <= u["date"] <= lic["through"]
                and order["state"] != "cancelled"
                and (order["destination"], order["currency"], order["origin"])
                == (lic["destination"], lic["currency"], lic["origin"])
                and product["codes"].get(lic["destination"], "").startswith(lic["prefix"])
            )
        ):
            exceptions.append({"id": u["id"], "reason": "license_scope_or_date"})
        elif (
            u["units"] > bal["remainingUnits"]
            or u["valueMinor"] > bal["remainingMinor"]
            or assigned[key] + u["units"] > line["quantity"]
        ):
            exceptions.append({"id": u["id"], "reason": "license_or_order_limit"})
        else:
            assigned[key] += u["units"]
            bal["remainingUnits"] -= u["units"]
            bal["remainingMinor"] -= u["valueMinor"]
            bal["usages"].append(u["id"])
    return {"balances": list(balances.values()), "exceptions": exceptions}


def origins(f, asof):
    rows = []
    for bom in f["bom"].values():
        p, rule = f["product"].get(bom["sku"]), f["originRule"].get(bom["rule"])
        row = {"bom": bom["id"], "sku": bom["sku"], "status": "rule_review_required", "supplierRequests": []}
        rows.append(row)
        if not p or not rule or not rule["from"] <= asof <= rule["through"] or p["origin"] != rule["exporter"]:
            continue
        finished = p["codes"].get(rule["destination"], "")
        if not finished.startswith(rule["prefix"]):
            continue
        nonorigin = []
        if sum(i["valueMinor"] for i in bom["parts"]) > bom["valueMinor"]:
            row["status"] = "valuation_review_required"
            continue
        for part in bom["parts"]:
            certs = [
                v
                for v in f["attestation"].values()
                if (v["agreement"], v["part"], v["supplier"])
                == (rule["agreement"], part["part"], part["supplier"])
                and v["from"] <= asof <= v["through"]
            ]
            if not certs or len({v["originating"] for v in certs}) != 1:
                row["supplierRequests"].append(
                    {"supplier": part["supplier"], "part": part["part"], "agreement": rule["agreement"]}
                )
            elif not certs[0]["originating"]:
                nonorigin.append(part)
        if row["supplierRequests"]:
            row["status"] = "supplier_evidence_required"
            continue
        row["ruleEvidence"] = rule["evidence"]
        if rule["method"] == "RVC_BUILD_DOWN":
            net = bom["valueMinor"] - sum(p["valueMinor"] for p in nonorigin)
            row["regionalValueBp"] = net * 10000 // bom["valueMinor"]
            passes = net * 10000 >= bom["valueMinor"] * rule["thresholdBp"]
        else:
            passes = all(p["hs6"][:4] != finished[:4] for p in nonorigin)
        row["status"] = "rule_met_for_review" if passes else "rule_not_met"
    return rows


def inventory_and_claims(f, asof):
    lots = {
        v["id"]: {
            "lot": v["id"],
            "warehouse": v["warehouse"],
            "sku": v["sku"],
            "country": v["country"],
            "units": v["units"],
            "domestic": 0,
            "reexport": 0,
            "remaining": v["units"],
        }
        for v in f["lot"].values()
        if v["date"] <= asof
    }
    releases, exceptions = {}, []
    for m in sorted(f["movement"].values(), key=lambda r: (r["date"], r["id"])):
        if m["date"] > asof:
            continue
        lot = f["lot"].get(m["lot"])
        bal = lots.get(m["lot"])
        if not bal or m["date"] < lot["date"] or m["units"] > bal["remaining"]:
            exceptions.append({"id": m["id"], "reason": "insufficient_or_unavailable_lot"})
            continue
        before = bal["units"] - bal["remaining"]
        bal["remaining"] -= m["units"]
        bal["reexport" if m["type"] == "reexport" else "domestic"] += m["units"]
        # Cumulative allocation prevents rounding the same duty unit into two releases.
        share = (
            lot["paidDutyMinor"] * (before + m["units"]) // lot["units"]
            - lot["paidDutyMinor"] * before // lot["units"]
        )
        if m["type"] == "reexport":
            releases[m["id"]] = {
                "movement": m["id"],
                "lot": lot["id"],
                "country": lot["country"],
                "dutyShareMinor": share,
                "currency": lot["currency"],
                "exportDate": m["date"],
                "importEvidence": lot["evidence"],
                "exportEvidence": m["evidence"],
            }
    claimed, claims, claim_exceptions = set(), [], []
    for c in sorted(f["claim"].values(), key=lambda r: (r["date"], r["id"])):
        if c["date"] > asof:
            continue
        movement, rule = releases.get(c["movement"]), f["claimRule"].get(c["rule"])
        if (
            not movement
            or c["movement"] in claimed
            or not rule
            or movement["country"] != rule["country"]
            or not (rule["from"] <= movement["exportDate"] <= c["date"] <= rule["through"])
        ):
            claim_exceptions.append({"id": c["id"], "reason": "claim_scope_or_duplicate"})
            continue
        claimed.add(c["movement"])
        claims.append(
            {
                **movement,
                "id": c["id"],
                "rateBp": rule["eligibleBp"],
                "estimatedClaimMinor": movement["dutyShareMinor"] * rule["eligibleBp"] // 10000,
                "evidence": c["evidence"],
                "ruleEvidence": rule["evidence"],
            }
        )
    return {
        "workpapers": claims,
        "unclaimedReexports": sorted(set(releases) - claimed),
        "exceptions": claim_exceptions,
    }, {"lots": list(lots.values()), "exceptions": exceptions}


def market(f, asof):
    groups = {}
    for t in f["trade"].values():
        if t["period"] > asof:
            continue
        key = (
            t["source"],
            t["period"][:4],
            t["reporter"],
            t["partner"],
            t["direction"],
            t["hs"][:6],
            t["currency"],
            t.get("buyer"),
            t.get("supplier"),
        )
        groups[key] = groups.get(key, 0) + t["valueMinor"]
    return [
        dict(
            zip(("source", "year", "reporter", "partner", "flow", "hs6", "currency", "buyer", "supplier"), k),
            valueMinor=v,
        )
        for k, v in sorted(groups.items(), key=lambda x: (-x[1], str(x[0])))
    ]
