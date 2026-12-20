"""Synthetic preflight. No external I/O, address resolution, filing or release."""
from dataclasses import dataclass
from datetime import datetime
import re


@dataclass(frozen=True)
class Scope:
    tenant: str
    job: str
    lane: str
    party: str
    purpose: str
    shipment_digest: str
    estimate: str
    snapshot: int
    generation: int


@dataclass(frozen=True)
class Evidence:
    bound: Scope
    allowed: frozenset[str]
    available: frozenset[str]
    expires: datetime
    consent: bool
    reviewed: bool
    documents: bool
    synchronized: bool


@dataclass(frozen=True)
class Plan:
    state: str
    fields: tuple[str, ...] = ()


# Demo requirements for two fictional lanes, not country rules.
POLICY = {
    ("AA-BB", "recipient-broker", "declaration"): {"country", "postal", "locality"},
    ("AA-BB", "delivery-partner", "delivery"): {"country", "postal", "line"},
    ("BB-AA", "recipient-broker", "declaration"): {"country", "locality", "line"},
    ("BB-AA", "delivery-partner", "delivery"): {"country", "locality", "line", "contact"},
}
DENY, REVIEW = Plan("DENY"), Plan("REVIEW")


def preflight(scope, evidence, direction, quote, now):
    """Trusted snapshots in; only names of required fields out. Never an authorization."""
    if type(scope) is not Scope or type(evidence) is not Evidence:
        return DENY
    if not all(type(x) is str and x.strip() for x in (
        scope.tenant, scope.job, scope.lane, scope.party, scope.purpose,
        scope.shipment_digest, scope.estimate
    )) or not re.fullmatch("[0-9a-f]{64}", scope.shipment_digest):
        return DENY
    if any(type(x) is not int or x < 0 for x in (scope.snapshot, scope.generation)):
        return DENY
    if (type(evidence.bound) is not Scope or evidence.bound != scope
            or type(evidence.bound.snapshot) is not int
            or type(evidence.bound.generation) is not int
            or evidence.consent is not True):
        return DENY
    if (scope.party, scope.purpose) not in {(p, t) for _, p, t in POLICY}:
        return DENY
    if type(direction) is not dict or type(quote) is not dict:
        return REVIEW
    if quote.get("status") == "blocked":
        return DENY
    if (direction.get("productionAuthorized") is not False or any(
        quote.get(k) is not False for k in
        ("shippingAuthorized", "productionAuthorized", "checkoutReady")
    )):
        return REVIEW
    required = POLICY.get((scope.lane, scope.party, scope.purpose))
    if (not required or direction.get("direction") != scope.lane
            or direction.get("standardTerritoryRoute") != "cross_border"
            or direction.get("territoryReviewRequired") is not False
            or quote.get("shipmentDigest") != scope.shipment_digest
            or quote.get("estimateId") != scope.estimate
            or quote.get("status") != "estimated"):
        return REVIEW
    if type(evidence.allowed) is not frozenset or not required <= evidence.allowed:
        return DENY
    if (type(evidence.available) is not frozenset or not required <= evidence.available
            or not all(x is True for x in (
                evidence.reviewed, evidence.synchronized, evidence.documents))):
        return REVIEW
    try:
        end = datetime.fromisoformat(quote.get("expiresAt"))
        if any(type(t) is not datetime or t.utcoffset() is None
               for t in (now, end, evidence.expires)):
            return REVIEW
        if now >= evidence.expires:
            return DENY
        if now >= end:
            return REVIEW
    except (ValueError, TypeError, OverflowError):
        return REVIEW
    return Plan("FIELDS_ONLY", tuple(sorted(required)))
