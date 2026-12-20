"""Regression and exhaustive synthetic preflight checks. Python 3.12 stdlib."""
import json
import unittest
from dataclasses import replace
from datetime import datetime, timezone, timedelta
from collections import Counter
from itertools import product
from pathlib import Path

from border import Scope, Evidence, preflight, DENY, REVIEW

NOW = datetime(2026, 12, 20, tzinfo=timezone.utc)
FIELDS = frozenset({"country", "postal", "line", "locality", "contact", "name"})
S = Scope("t", "j", "AA-BB", "delivery-partner", "delivery", "a"*64, "est", 2, 1)
E = Evidence(S, FIELDS, FIELDS, NOW+timedelta(hours=1), True, True, True, True)
D = dict(direction=S.lane, standardTerritoryRoute="cross_border",
         territoryReviewRequired=False, productionAuthorized=False)
Q = dict(shipmentDigest=S.shipment_digest, estimateId=S.estimate, status="estimated",
         expiresAt="2026-12-20T00:30:00Z", checkoutReady=False,
         productionAuthorized=False, shippingAuthorized=False)


def check_projection_contract(spec):
    """Check just the upstream fields this demo consumes, not an entire response."""
    api = json.loads(Path(spec).read_text())
    route = api["paths"]["/v1/worldwide/direction"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]
    quote = api["components"]["schemas"]["PilotQuote"]
    response = api["paths"]["/v1/worldwide/quote"]["post"]["responses"]["200"]["content"]["application/json"]["schema"]
    assert response["$ref"] == "#/components/schemas/PilotQuote"
    for schema, sample in ((route, D), (quote, Q)):
        assert sample.keys() <= set(schema["required"])
        for k in sample.keys():
            if k.endswith("Authorized") or k == "checkoutReady":
                assert schema["properties"][k]["const"] is False
    assert "estimated" in quote["properties"]["status"]["enum"]
    assert "cross_border" in route["properties"]["standardTerritoryRoute"]["enum"]
    return api["info"]["version"]


class GateTests(unittest.TestCase):
    def test_two_directions(self):
        self.assertEqual(preflight(S,E,D,Q,NOW).fields, ("country","line","postal"))
        reverse = replace(S,lane="BB-AA",shipment_digest="b"*64,estimate="rev")
        self.assertEqual(preflight(reverse, replace(E,bound=reverse), D|dict(direction="BB-AA"),
                         Q|dict(shipmentDigest="b"*64,estimateId="rev"),NOW).fields,
                         ("contact","country","line","locality"))
        self.assertEqual(preflight(reverse,replace(E,bound=reverse),D,Q,NOW), REVIEW)

    def test_missing(self):
        for src in (D,Q):
            for k in src:
                bad = {a:b for a,b in src.items() if a != k}
                self.assertEqual(preflight(S,E,bad if src is D else D,
                                           bad if src is Q else Q,NOW), REVIEW)
        self.assertEqual(preflight(S,replace(E,available=FIELDS-{"postal"}),D,Q,NOW), REVIEW)
        self.assertEqual(preflight(S,replace(E,allowed=FIELDS-{"postal"}),D,Q,NOW), DENY)

    def test_scope(self):
        for k,v in vars(S).items():
            bad = replace(S, **{k: v+1 if type(v) is int else "other"})
            self.assertEqual(preflight(S,replace(E,bound=bad),D,Q,NOW), DENY)
        for party in ("buyer","sender","friend","merchant","portal","agent","log"):
            x = replace(S, party=party)
            self.assertEqual(preflight(x,replace(E,bound=x),D,Q,NOW), DENY)
        self.assertEqual(preflight(S,replace(E,bound=replace(S,generation=True)),D,Q,NOW),DENY)

    def test_expiry(self):
        for end in (None, 10, "invalid", "2026-12-20T00:00:00Z","2026-12-20T09:00:00+09:00"):
            self.assertEqual(preflight(S,E,D,Q|dict(expiresAt=end),NOW), REVIEW)
        self.assertEqual(preflight(S,replace(E,expires=NOW),D,Q,NOW),DENY)

    def test_unsupported(self):
        for k in ("shippingAuthorized","productionAuthorized","checkoutReady"):
            self.assertEqual(preflight(S,E,D,Q|{k:True},NOW), REVIEW)
        for st in ("review_required","out_of_scope","unknown"):
            self.assertEqual(preflight(S,E,D,Q|dict(status=st),NOW),REVIEW)
        self.assertEqual(preflight(S,E,D,Q|dict(status="blocked"),NOW),DENY)
        self.assertEqual(preflight(S,E,D|dict(standardTerritoryRoute="domestic"),Q,NOW),REVIEW)

    def test_deleting_unneeded_values(self):
        for k in ("name","locality","contact"):
            self.assertEqual(preflight(S,replace(E,available=FIELDS-{k}),D,Q,NOW),
                             preflight(S,E,D,Q,NOW))


def matrix():
    totals=Counter()
    # Independent expectation for one direction and two valid audience/purpose pairs.
    need = {"delivery-partner":{"country","line","postal"},
            "recipient-broker":{"country","postal","locality"}}
    for party,purpose,bits in product(
            ["delivery-partner","recipient-broker","sender","merchant"],
            ["delivery","declaration"],product((False,True),repeat=10)):
        consent,review,docs,sync,bound,allowed,valid,route,estimate,available = bits
        scope=replace(S,party=party,purpose=purpose)
        evidence=replace(E,bound=scope if bound else replace(scope,generation=0),
                         consent=consent, reviewed=review,documents=docs,synchronized=sync,
                         allowed=FIELDS if allowed else FIELDS-{"country"},
                         available=FIELDS if available else FIELDS-{"country"})
        result=preflight(scope,evidence,D|dict(territoryReviewRequired=not route),
                         Q|dict(status="estimated" if estimate else "review_required"),
                         NOW if valid else E.expires)
        permitted = all(bits) and (party,purpose) in {
            ("recipient-broker","declaration"),("delivery-partner","delivery")}
        expected = need[party] if permitted else set()
        assert set(result.fields)==expected and (result.state=="FIELDS_ONLY")==permitted
        totals["cases"]+=1
        totals[result.state]+=1
        totals["field_names"]+=len(result.fields)
        # Deliberately weak comparison, even though no API grants a release.
        if estimate:
            totals["estimate_only_plans"]+=1
            totals["estimate_only_unjustified"]+=int(not permitted)
            totals["estimate_only_field_names"]+=len(FIELDS)
    return dict(totals)


if __name__=="__main__":
    if not __debug__:raise RuntimeError("Run with assertions enabled")
    import sys
    version=check_projection_contract(sys.argv[1]) if len(sys.argv)>1 else "skipped"
    unittest.main(argv=[sys.argv[0]],exit=False,verbosity=2).result.wasSuccessful() or sys.exit(1)
    print(json.dumps(dict(openapi_projection=version,units=6,matrix=matrix()),indent=2))
