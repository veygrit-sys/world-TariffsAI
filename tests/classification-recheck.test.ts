import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { candidateCatalog, deadline, recheckPlan, reviewSummary } from "../scripts/classification-recheck.ts";
import { ClassificationCatalog, loadClassificationCatalog } from "../src/classification-catalog.ts";
import { classificationRollout } from "../src/classification-rollout.ts";
import { proposeClassification } from "../src/classification.ts";
import { loadDataset } from "../src/dataset.ts";
import { parseObservationLedger } from "../src/source-observations.ts";

const data = loadDataset();
const base = loadClassificationCatalog({}, data);
const day = "2026-12-21";
const clock = new Date(day + "T00:00:00Z");
const draft = candidateCatalog(base, data, day);
const ledger = parseObservationLedger(JSON.parse(
  readFileSync(new URL("../monitoring/observations.json", import.meta.url), "utf8"),
));

test("inclusive review and applicability windows alert at 7, 3 and 1 days", () => {
  for (const [date, stage] of [["10", "later"], ["11", "d7"], ["15", "d3"], ["17", "d1"],
    ["18", "today"], ["19", "expired"]]) {
    for (const [review, through] of [["2026-12-18", "2026-12-30"], ["2026-12-30", "2026-12-18"]] as const)
      assert.equal(deadline(review, through, "2026-12-" + date).stage, stage);
  }
  assert.throws(() => deadline(day, day, "2026-02-30"), /INVALID_RECHECK_DATE/);
});

test("review groups do not double count shared or multiple dependencies", () => {
  const plan = recheckPlan(base, ledger, day);
  assert.equal(plan.activeRules, 0);
  assert.equal(plan.buckets.expired, 271);
  assert.equal(plan.heldRules, 664);
  assert.equal(new Set(plan.queue.flatMap(g => g.ruleIds)).size, 664);
  assert.equal(plan.queue.reduce((n, g) => n + g.held, 0), 664);
  assert.equal(base.rules.filter(r => r.sourceIds.length > 1).length, 363);
  assert.deepEqual(plan.queue.slice(0, 2).map(g => g.rulesPerDocument), [27, 27]);
  const revised = recheckPlan(draft, ledger, day);
  assert.equal(revised.activeRules, 98);
  assert.equal(revised.activeRegions, 45);
  assert.equal(revised.buckets.expired, 262);
  assert.equal(revised.heldRules, 566);
  assert.deepEqual(revised.observations, plan.observations);
  assert.match(reviewSummary(base, ledger, data, day), /45地域、98候補、保留 566/);
  assert.throws(() => candidateCatalog(draft, data, day), /RECHECK_BASE_OR_DATE_MISMATCH/);
  assert.throws(() => candidateCatalog(base, data, "2026-12-20"), /RECHECK_BASE_OR_DATE_MISMATCH/);
});

test("existing rollout verifies the gap, scope, expiry and a missing dependency", () => {
  function count(catalog: ClassificationCatalog, date: string, now = date) {
    const report = classificationRollout({ hsEdition: "all", limit: 250, date },
      catalog, data, new Date(now + "T00:00:00Z"));
    assert.equal(report.shippingAuthorized, false);
    assert.equal(report.productionAuthorized, false);
    return report.destinations.reduce((n, row) => n + row.activeRuleCount, 0);
  }
  assert.equal(count(base, "2026-12-18"), 664);
  assert.equal(count(base, "2026-12-19"), 0);
  assert.equal(count(draft, "2026-12-20", day), 0);
  assert.equal(count(draft, day), 98);
  assert.equal(count(draft, "2026-12-30"), 98);
  assert.equal(count(draft, "2026-12-31"), 80);
  assert.equal(count(draft, "2027-01-21"), 0);
  const missing = new ClassificationCatalog({ version: draft.version, rules: draft.rules,
    sources: draft.sources.map(s => s.id === "wco-uemoa-hs2022-adoption-20260617" ? base.source(s.id) : s),
  }, data);
  assert.equal(count(missing, day), 74);
});

test("all 98 positive and contradictory specimens stay unapproved", () => {
  let tested = 0;
  const held = new Set(recheckPlan(draft, ledger, day).heldIds);
  for (const rule of draft.rules.filter(r => !held.has(r.id))) {
    const attributes = Object.fromEntries(Object.entries(rule.attributeConditions).map(([k, v]) => [k, v[0]!]));
    const request = {
      context: { country: rule.country, direction: "import", date: day, hsEdition: "HS2022" },
      product: { merchantId: "sample", sku: rule.id, revision: "1", description: rule.keywords[0], attributes },
    };
    const result = proposeClassification(request, draft, data, clock);
    const hit = result.candidates.find(r => r.ruleId === rule.id);
    assert.equal(hit?.eligibleForApproval, false, rule.id);
    assert.equal(hit?.classificationConfirmed, false);
    assert.deepEqual(hit?.missingAttributes, []);
    attributes.product_type = "contradictory";
    assert.ok(!proposeClassification(request, draft, data, clock).candidates.some(r => r.ruleId === rule.id));
    if (rule.hs6 === "630790") {
      attributes.product_type = "beanbag_shell";
      delete attributes.straps;
      assert.equal(proposeClassification(request, draft, data, clock).status, "needs_attributes");
    }
    tested++;
  }
  assert.equal(tested, 98);
});
