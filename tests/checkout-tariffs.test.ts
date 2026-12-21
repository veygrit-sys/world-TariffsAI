// These checks require the historical TL, EAC and US tariff packs.
import assert from "node:assert/strict";
import test from "node:test";
import { previewVeygritCheckout } from "../src/checkout.ts";
import { planCustoms } from "../src/customs-plan.ts";
import { loadTariffCatalog } from "../src/tariffs.ts";
import type { VeygritPorts } from "../src/veygrit.ts";
import { data, now, shipment } from "./helpers.ts";
import { input, ports } from "./fixtures/verified-order.ts";

test("an exact same-day compiled reference stays visible but cannot satisfy the checkout tariff requirement", () => {
  const importDate = "2026-11-12";
  const base = shipment({ destinationCountry: "TL", currency: "USD", importDate });
  const plan = planCustoms({
    shipment: { ...base, items: base.items.map((item) => ({ ...item, hs6: "040900" })) },
    lines: [{ itemId: "line1", tariffCode: "04090000", rateTreatment: "general" }],
  }, data, loadTariffCatalog(data), new Date(importDate + "T00:00:00Z"));
  assert.equal(plan.lines[0]?.tariffReferences?.status, "schedule_reference");
  assert.equal(plan.lines[0]?.tariffReferences?.matches[0]?.rates[0]?.expression, "2.50%");
  assert.deepEqual(plan.checkout.goodsSubtotal, { currency: "USD", value: "100.00" });
  assert.equal(plan.checkout.requiresRequote, true);
  assert.ok(plan.checkout.customsAmountHold.reasons.includes("DATED_TARIFF_REFERENCE_REQUIRED"));
  assert.equal(plan.checkout.importTaxAndDuty.knownSubtotal, null);
  assert.equal(plan.checkout.landedCostTotal, null);
});

test("EAC published stays apply to the destination and retain their separate rates", () => {
  const day = "2026-11-12";
  const catalog = loadTariffCatalog(data);
  for (const [destinationCountry, expected] of [["KE", "25"], ["UG", "10"]] as const) {
    const result = catalog.lookup({ destinationCountry, originCountry: "JP", code: "85171300", date: day });
    assert.equal(result.status, "schedule_reference");
    assert.equal(result.snapshot?.scope, "compiled_reference");
    assert.equal(result.matches[0]?.rates[0]?.adValoremPercent, expected);
    assert.equal(result.applicableRate, null);
  }
});

test("verified checkout uses the order's scoped tariff code and holds after the reference date", async () => {
  const base = ports();
  const verifiedPorts: VeygritPorts = {
    ...base,
    loadOrder: async (request) => {
      const order = (await base.loadOrder(request))!;
      return {
        ...order,
        shipment: { ...order.shipment, destinationCountry: "US", currency: "USD" },
        customs: { lines: [{ itemId: "line1", tariffCode: "6912.00.10.00" }] },
      };
    },
    resolveCustomsScope: async () => ({ country: "US", zone: "standard" }),
  };
  const current = await previewVeygritCheckout(input, verifiedPorts, data, now);
  assert.ok(!current.customsAmountHold.reasons.includes("DATED_TARIFF_REFERENCE_REQUIRED"));
  assert.ok(current.customsAmountHold.reasons.includes("IMPORT_CHARGES_UNRESOLVED"));
  const uncovered = await previewVeygritCheckout(input, {
    ...verifiedPorts,
    loadOrder: async (request) => {
      const order = (await verifiedPorts.loadOrder(request))!;
      return { ...order, shipment: { ...order.shipment, importDate: "2026-11-13" } };
    },
  }, data, now);
  assert.ok(uncovered.customsAmountHold.reasons.includes("DATED_TARIFF_REFERENCE_REQUIRED"));
  assert.equal(uncovered.importTaxAndDuty.knownSubtotal, null);
  assert.deepEqual(uncovered.goodsSubtotal, current.goodsSubtotal);
});
