import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { prepareWorkbench, previewWorkbenchClassification, type WorkbenchOrder } from "../src/workbench.ts";
import { applyObservations, emptyLedger } from "../src/source-observations.ts";
import { loadTariffCatalog } from "../src/tariffs.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { data } from "./helpers.ts";

const sample = () =>
  JSON.parse(
    readFileSync(new URL("../examples/customs-workbench.json", import.meta.url), "utf8"),
  ) as WorkbenchOrder;
const now = new Date("2026-12-07T00:30:00Z");
const ledger = applyObservations(emptyLedger(), {
  startedAt: now.toISOString(),
  results: ["JP", "US"].map((country) => ({
    country,
    edition: "synthetic",
    status: "acquired_for_review",
    assets: [{ kind: "base_schedule", url: "https://example.test/reference", sha256: "a".repeat(64) }],
    failures: [],
  })),
});
const inspect = (order: WorkbenchOrder) =>
  prepareWorkbench(order, data, loadTariffCatalog(data), loadClassificationCatalog({}, data), [], ledger, now);

test("one order feeds the four stages; missing authority and fees hold buyer-facing totals", () => {
  const order = sample(),
    original = structuredClone(order);
  const view = inspect(order);
  assert.deepEqual(order, original);
  assert.equal(view.classification[0]!.confirmed, false);
  assert.ok(view.pricing.holds.includes("CLASSIFICATION_REVIEW_REQUIRED"));
  assert.ok(view.pricing.holds.includes("CARRIER_BILLING_CONFIRMATION_REQUIRED"));
  assert.equal(view.pricing.total, null);
  assert.ok(view.pricing.charges.every((c) => c.amount === null));
  assert.equal(view.compliance.shippingAuthorized, false);
  assert.equal(view.paperwork.draft.items[0]!.goodsValue.value, "68.00");
  assert.equal(view.paperwork.draft.submittedToCustoms, false);
  assert.equal(view.paperwork.draft.items[0]!.confirmedTariffCode, null);
  const output = JSON.stringify(view);
  for (const privateRef of ["demo-address", "demo-grant"]) assert.ok(!output.includes(privateRef));
  order.sourceReviews = Object.fromEntries(
    Object.entries(ledger.countries).map(([c, r]) => [c, r.fingerprint!]),
  );
  assert.ok(inspect(order).references.every((r) => r.status === "current"));
  assert.equal(inspect(order).pricing.total, null);
  order.quote.plan.shipment.items[0]!.quantity = 3;
  const revision = inspect(order).paperwork;
  assert.notEqual(revision.digest, view.paperwork.digest);
  assert.equal(revision.draft.items[0]!.goodsValue.value, "102.00");
});

test("a different merchant or order cannot obtain the trusted review", () => {
  const other = sample();
  other.quote.orderId = "another-order";
  assert.throws(() => inspect(other), /BINDING_MISMATCH/);
  const otherMerchant = sample();
  otherMerchant.classification.authenticatedMerchantId = "different-merchant";
  assert.throws(() => inspect(otherMerchant), /BINDING_MISMATCH/);
});

test("two legitimate order lines may reference the same SKU", () => {
  const order = sample();
  const line = structuredClone(order.quote.plan.shipment.items[0]!);
  const binding = structuredClone(order.classification.bindings[0]!);
  line.id = binding.itemId = "second-item";
  order.quote.plan.shipment.items.push(line);
  order.classification.bindings.push(binding);
  const view = inspect(order);
  assert.equal(view.classification.length, 2);
  assert.equal(view.paperwork.draft.items.length, 2);
  assert.equal(view.pricing.total, null);
});

test("the operator can answer multiple real questions together for a single order line", () => {
  const order = sample(),
    product = order.classification.bindings[0]!.product;
  delete product.attributes.material;
  const item = inspect(order).classification[0]!;
  assert.equal(item.itemId, "bottle");
  const material = item.attributeQuestions.find((q) => q.key === "material")!;
  const insulation = item.attributeQuestions.find((q) => q.key === "insulation")!;
  assert.ok(material.choices.includes("stainless_steel"));
  assert.ok(insulation.choices.includes("vacuum_double_wall"));
  const preview = (input: unknown) =>
    previewWorkbenchClassification(order, input, loadClassificationCatalog({}, data), data, now);
  const attributes = { material: "stainless_steel", insulation: "vacuum_double_wall" };
  assert.equal(
    preview({ itemId: "bottle", attributes: { material: attributes.material } }).status,
    "needs_attributes",
  );
  const result = preview({ itemId: "bottle", attributes });
  assert.equal(result.hs6, "961700");
  assert.equal(result.confirmed, false);
  assert.equal(product.attributes.material, undefined);
  order.quote.plan.shipment.items.push({ ...order.quote.plan.shipment.items[0]!, id: "extra" });
  order.classification.bindings.push({ itemId: "extra", product });
  assert.throws(() => preview({ sku: product.sku, attributes }), /ORDER_LINE_REQUIRED/);
  assert.equal(preview({ itemId: "extra", sku: product.sku, attributes }).itemId, "extra");
  assert.throws(() => preview({ itemId: "bottle", sku: "wrong", attributes }), /ORDER_LINE_REQUIRED/);
  assert.throws(() => preview({ itemId: "bottle", attributes: { constructor: "x" } }), /INVALID_ATTRIBUTE/);
});
