import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { planCustoms } from "../src/customs-plan.ts";
import { createDataReviewReport } from "../src/data-review.ts";
import { validateDataset } from "../src/data-schema.ts";
import { currentRule, reviewAsOf } from "../src/dataset.ts";
import { assess } from "../src/engine.ts";
import { importSettlementCoverage } from "../src/import-settlement-coverage.ts";
import { loadTariffCatalog } from "../src/tariffs.ts";
import type { Rule, Shipment } from "../src/types.ts";
import { data, shipment } from "./helpers.ts";

const catalog = loadTariffCatalog(data);
const reviewedOn = "2026-12-21";
const renewed = new Date("2026-12-20T15:00:00Z");
const last = new Date("2026-12-31T14:59:59.999Z");
const expired = new Date("2026-12-31T15:00:00Z");

test("each renewal has dated evidence and covers the exact rule inputs", () => {
  const sourceIds: string[] = [], ruleIds: string[] = [];
  for (const area of ["JP", "CN_US", "EU", "GENERAL", "GB", "OCEANIA", "SG"]) {
    const file = new URL("../docs/" + area + "_SOURCE_REVIEW_20261221.json", import.meta.url);
    const review = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(review.reviewedOn, reviewedOn);
    assert.equal(review.reviewBy, "2026-12-31");
    assert.equal(review.productionAuthorized, false);
    for (const row of review.sources) {
      const source = data.sources.find(s => s.id === row.sourceId)!;
      assert.equal(source.url, row.url);
      assert.equal(source.verification, "primary_rechecked");
      assert.equal(reviewAsOf(data, source, reviewedOn).reviewBy, review.reviewBy);
      assert.ok(row.sections && row.findingJa);
      sourceIds.push(row.sourceId);
    }
    for (const row of review.rules) {
      const rule = data.rules.find(r => r.id === row.id)!;
      assert.equal(reviewAsOf(data, rule, reviewedOn).reviewBy, review.reviewBy);
      for (const key of ["sourceIds", "threshold", "currency", "flatDuty", "vatBps"] as const)
        assert.deepEqual(row[key], rule[key]);
      assert.ok(rule.sourceIds.every(id => sourceIds.includes(id)));
      ruleIds.push(row.id);
    }
  }
  const entries = data.reviewHistory!.filter(row => row.reviewedOn === reviewedOn);
  assert.deepEqual(sourceIds.sort(), entries.flatMap(row => row.sourceIds).sort());
  assert.deepEqual(ruleIds.sort(), entries.flatMap(row => row.ruleIds).sort());
  assert.equal(new Set(sourceIds).size, 39);
  assert.equal(new Set(ruleIds).size, 6);
});

test("deadline reports preserve the gap and distinguish new reviews from first observations", () => {
  const previous = createDataReviewReport(data, { now: new Date(renewed.getTime() - 1) });
  assert.equal(previous.primarySourcesExpired.length, 35);
  assert.equal(previous.primarySourcesUpcoming.length, 4);
  assert.equal(previous.activeRulesExpired.length, 6);
  const beforeWindow = createDataReviewReport(data, { now: renewed });
  assert.equal(beforeWindow.activeRulesUpcoming.length, 0);
  assert.equal(beforeWindow.primarySourcesUpcoming.length, 0);
  const current = createDataReviewReport(data, { date: "2026-12-24" });
  assert.equal(current.primarySourcesExpired.length, 0);
  assert.equal(current.activeRulesExpired.length, 0);
  assert.equal(current.primarySourcesUpcoming.length, 39);
  assert.equal(current.activeRulesUpcoming.length, 6);
  assert.equal(current.status, "due"); // Fee and control windows remain independent.
  assert.deepEqual(current.referenceCoverage?.tracked, previous.referenceCoverage?.tracked);
  assert.equal(previous.referenceCoverage!.warnings.filter(r => r.status === "expired").length, 38);
  assert.deepEqual(current.referenceCoverage!.warnings.filter(r => r.status === "expired").map(r => r.id),
    ["za_itac_petroleum"]);
  assert.equal(createDataReviewReport(data, { now: last }).activeRulesDueToday.length, 6);
  assert.equal(createDataReviewReport(data, { now: expired }).activeRulesExpired.length, 6);
});

const cases: Record<string, Partial<Shipment>> = {
  GB_LOW_VALUE: {},
  EU_TEMP_LOW_VALUE: { destinationCountry: "FR", currency: "EUR", regime: "ioss",
    euDeclaration: { itemCount: 1, countConfirmed: true } },
  JP_LOW_VALUE: { originCountry: "CN", destinationCountry: "JP", currency: "JPY",
    customsValue: "10000", customsValueConfirmed: true, freight: "0", insurance: "0",
    items: [{ ...shipment().items[0]!, originCountry: "CN", unitValue: "10000" }] },
  AU_LOW_VALUE_POST: { destinationCountry: "AU", currency: "AUD", transport: "post",
    customsValue: "1000", customsValueConfirmed: true },
  SG_LOW_VALUE: { destinationCountry: "SG", currency: "SGD" },
  NZ_LOW_VALUE: { destinationCountry: "NZ", currency: "NZD" },
};

for (const [id, changes] of Object.entries(cases)) {
  test(id + " preserves the pause and reopens only through the inclusive JST deadline", () => {
    const request = shipment({ ...changes, importDate: reviewedOn });
    const backdated = { ...request, importDate: "2026-11-25" };
    assert.equal(assess(backdated, data, new Date(renewed.getTime() - 1)).charges.length, 0);
    assert.equal(currentRule(data, id, reviewedOn, new Date("2026-11-25")), null);
    const result = assess(request, data, renewed);
    assert.equal(result.status, "partial_estimate");
    assert.ok(result.charges.length && result.charges.every(c => c.ruleId === id));
    assert.equal(result.shippingAuthorized, false);
    assert.equal(result.checkoutReady, false);
    assert.equal(result.landedCostTotal, null);
    const interim = assess({ ...request, importDate: "2026-12-29" }, data, new Date("2026-12-29T00:00:00+09:00"));
    assert.equal(interim.status, "partial_estimate");
    const final = assess({ ...request, importDate: "2026-12-31" }, data, last);
    assert.equal(final.expiresAt, expired.toISOString());
    assert.ok(final.charges.length > 0);
    assert.equal(assess(backdated, data, expired).charges.length, 0);
    assert.equal(assess({ ...request, importDate: "2027-01-01" }, data, renewed).charges.length, 0);
  });
}

test("an earlier source deadline overrides a renewed rule and limits the estimate lifetime", () => {
  const shorter = structuredClone(data);
  shorter.sources.find(s => s.id === "primary-gb-duty")!.reviewBy = reviewedOn;
  const request = shipment({ importDate: reviewedOn });
  assert.equal(assess(request, shorter, new Date("2026-12-21T14:59:59.999Z")).expiresAt,
    "2026-12-21T15:00:00.000Z");
  assert.equal(assess(request, shorter, new Date("2026-12-21T15:00:00Z")).charges.length, 0);
});

test("customs guidance excludes future, unobserved and overdue sources", () => {
  const guidance = (importDate: string, now: Date) =>
    planCustoms({ shipment: shipment({ importDate }) }, data, catalog, now).guidanceSources;
  assert.equal(guidance("2026-11-11", new Date("2026-11-09")).length, 0);
  assert.equal(guidance("2026-11-25", new Date("2026-12-20T12:00:00Z")).length, 0);
  assert.equal(guidance(reviewedOn, renewed).length, 6);
  assert.equal(guidance("2027-01-01", renewed).length, 0);
  assert.equal(guidance(reviewedOn, expired).length, 0);
});

test("EU screening uses the rule's July start separately from the November document change", () => {
  for (const date of ["2026-06-30", "2026-07-01", "2026-10-31", "2026-11-01"]) {
    const result = importSettlementCoverage({ originCountry: "JP", destinationCountry: "DE", date },
      data, catalog, renewed);
    assert.equal(result.conditionalDutyRuleId, date < "2026-07-01" ? null : "EU_TEMP_LOW_VALUE");
    assert.equal(result.status, "date_review_required");
  }
});

test("NZ uses both aggregate goods value and any supplied customs valuation", () => {
  const nz = shipment({ ...cases.NZ_LOW_VALUE, importDate: reviewedOn, customsValueConfirmed: true });
  assert.equal(assess({ ...nz, customsValue: "1000" }, data, renewed).charges.length, 3);
  for (const [extra, code] of [
    [{ customsValue: "1000.01" }, "THRESHOLD_EXCEEDED"],
    [{ customsValue: "900", customsValueConfirmed: false }, "CUSTOMS_VALUE_REQUIRED"],
    [{ customsValue: "900", items: [{ ...nz.items[0]!, unitValue: "1000.01" }] }, "THRESHOLD_EXCEEDED"],
  ] as const) {
    const result = assess({ ...nz, ...extra }, data, renewed);
    assert.equal(result.charges.length, 0);
    assert.ok(result.findings.some(f => f.code === code));
  }
});

test("unknown IDs, duplicated renewals and invalid timelines are rejected", () => {
  const entry = data.reviewHistory![0]!;
  // Validate the core document before optional runtime registries are attached.
  const { version, sources, cards, rules, countries, supplementalRegions } = data;
  const core = { version, sources, cards, rules, countries, supplementalRegions };
  validateDataset({ ...core, reviewHistory: [entry] });
  for (const invalid of [[entry, entry], [{ ...entry, previousReviewBy: "2025-12-01" }],
    [{ ...entry, sourceIds: ["unknown"] }], [{ ...entry, reviewedOn: "2027-01-01" }]])
    assert.throws(() => validateDataset({ ...core, reviewHistory: invalid }), /INVALID_REVIEW_HISTORY/);
});

test("multiple reviews resolve by date independently of input order", () => {
  const rule: Rule = { ...data.rules[0]!, reviewBy: "2027-01-15" };
  const latest = { sourceIds: [], ruleIds: [rule.id], reviewedOn: "2027-01-02", previousReviewBy: "2026-12-31" };
  for (const history of [[latest, ...data.reviewHistory!], [...data.reviewHistory!, latest]]) {
    const replay = { ...data, reviewHistory: history };
    assert.equal(reviewAsOf(replay, rule, "2026-12-20").reviewBy, "2026-12-11");
    assert.equal(reviewAsOf(replay, rule, "2026-12-30").reviewBy, "2026-12-31");
    assert.equal(reviewAsOf(replay, rule, "2027-01-02").reviewBy, "2027-01-15");
  }
});
