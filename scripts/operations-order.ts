import { readFileSync } from "node:fs";
import { loadDataset } from "../src/dataset.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { loadClassificationEvents } from "../src/classification-store.ts";
import { applyClassificationAssignments } from "../src/classification-plan.ts";
import { routeClassification } from "../src/classification-routing.ts";
import { minor } from "../src/money.ts";
import type { WorkbenchOrder } from "../src/workbench.ts";

const [file, version] = process.argv.slice(2);
const revision = Number(version);
if (!file || !Number.isSafeInteger(revision) || revision < 1) throw new Error("INVALID_OPERATIONS_IMPORT");
const order: WorkbenchOrder = JSON.parse(readFileSync(file, "utf8"));
const data = loadDataset();
const catalog = loadClassificationCatalog(process.env, data);
const events = loadClassificationEvents();
const { plan } = applyClassificationAssignments(order.quote.plan, order.classification, catalog, events, data);
const { shipment } = plan;
const merchant = order.classification.authenticatedMerchantId;
const context = order.classification.context;
if (shipment.veygrit?.merchantId !== merchant || shipment.veygrit.orderId !== order.quote.orderId ||
    context.country !== shipment.destinationCountry || context.date !== shipment.importDate || context.direction !== "import" ||
    order.classification.bindings.length !== shipment.items.length) throw new Error("WORKBENCH_ORDER_BINDING_MISMATCH");

const records: object[] = [];
const lines = new Map<string, {sku: string; quantity: number; customsUnitMinor: number}>();
const productFacts = new Map<string, string>();
for (const binding of order.classification.bindings) {
  const item = shipment.items.find(i => i.id === binding.itemId);
  if (!item || binding.product.merchantId !== merchant || !item.originCountry)
    throw new Error("OPERATIONS_PRODUCT_BINDING_REQUIRED");
  const routed = routeClassification({product: binding.product, context}, catalog, events, data);
  const hint = routed.assignment.nationalCode ?? routed.selectedCandidate?.hs6 ?? routed.assignment.hs6;
  const sku = binding.product.sku;
  const product = {kind: "product", id: sku, revision, description: binding.product.description, origin: item.originCountry,
    codes: hint ? {[context.country]: hint} : {}};
  if (productFacts.has(sku) && productFacts.get(sku) !== JSON.stringify(product)) throw new Error("CONFLICTING_PRODUCT_FACTS");
  if (!productFacts.has(sku)) records.push(product);
  productFacts.set(sku, JSON.stringify(product));
  const unit = Number(minor(item.unitValue, shipment.currency));
  const old = lines.get(sku);
  if (!Number.isSafeInteger(unit) || (old && old.customsUnitMinor !== unit)) throw new Error("VALUATION_REVIEW_REQUIRED");
  lines.set(sku, {sku, customsUnitMinor: unit, quantity: (old?.quantity ?? 0) + item.quantity});
}
records.push({kind: "order", id: order.quote.orderId, revision, origin: shipment.originCountry, destination: shipment.destinationCountry, date: shipment.importDate,
  currency: shipment.currency, state: "open", lines: [...lines.values()]});
process.stdout.write(JSON.stringify({merchant, records}));
