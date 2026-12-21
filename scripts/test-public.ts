import { spawnSync } from "node:child_process";

// These suites use public reference data or create their own synthetic tariff packs.
const tests = [
  "tests/acquire-tariff-sources.test.ts",
  "tests/source-observations.test.ts",
  "tests/workbench.test.ts",
  "tests/workbench-geography.test.ts",
  "tests/assistant.test.ts",
  "tests/classification.test.ts",
  "tests/classification-countries.test.ts",
  "tests/classification-rollout.test.ts",
  "tests/classification-api.test.ts",
  "tests/classification-approvals.test.ts",
  "tests/classification-store.test.ts",
  "tests/classification-review.test.ts",
  "tests/classification-batch.test.ts",
  "tests/jp-stationery-intake.test.ts",
  "tests/jp-stationery-pilot-cycle.test.ts",
  "tests/classification-routing.test.ts",
  "tests/classification-routing-api.test.ts",
  "tests/classification-routing-approval.test.ts",
  "tests/classification-plan.test.ts",
  "tests/checkout.test.ts",
  "tests/import-controls.test.ts",
  "tests/veygrit.test.ts",
  "tests/renewal.test.ts",
  "tests/evidence-preview.test.ts",
  "tests/hs-products.test.ts",
  "tests/data.test.ts",
  "tests/data-review.test.ts",
  "tests/engine.test.ts",
  "tests/eu-us-review.test.ts",
  "tests/http.test.ts",
  "tests/import-settlement-worldwide.test.ts",
  "tests/import-settlement.test.ts",
  "tests/import-settlement-refactor.test.ts",
  "tests/import-settlement-ledger.test.ts",
  "tests/import-settlement-ledger-api.test.ts",
  "tests/invoice-reconciliation.test.ts",
  "tests/customs-benchmark.test.ts",
  "tests/shadow-ledger.test.ts",
  "tests/live-validation.test.ts",
  "tests/live-validation-api.test.ts",
  "tests/money.test.ts",
  "tests/native-server.test.ts",
  "tests/parcel-allocation.test.ts",
  "tests/japan-import-tax.test.ts",
  "tests/quote-charge-consistency.test.ts",
  "tests/pilot-cycle.test.ts",
  "tests/public-catalog.test.ts",
  "tests/rollout-market.test.ts",
  "tests/review-notification.test.ts",
  "tests/settlement-fx.test.ts",
  "tests/special-territories.test.ts",
  "tests/tariff-update.test.ts",
  "tests/trade-policy.test.ts",
];

// Each worker loads a full catalog. Keep memory bounded on small runners.
const concurrency = process.env.VEYGRIT_TEST_CONCURRENCY ?? "1";
if (!/^[1-4]$/.test(concurrency)) throw new Error("INVALID_TEST_CONCURRENCY");
const result = spawnSync(process.execPath, ["--test", "--test-concurrency=" + concurrency, ...tests], {
  cwd: new URL("../", import.meta.url),
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
