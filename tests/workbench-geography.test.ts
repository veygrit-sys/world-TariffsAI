import assert from "node:assert/strict";
import test from "node:test";
import { destinationPublications, geographicSample, selectedRoute, workbenchCountries } from "../scripts/workbench-geography.ts";
import { emptyLedger } from "../src/source-observations.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { loadTariffCatalog } from "../src/tariffs.ts";
import { prepareWorkbench } from "../src/workbench.ts";
import { data } from "./helpers.ts";

const now = new Date("2026-12-07T03:00:00Z");
const ledger = emptyLedger();
const countries = workbenchCountries(data, ledger, now);
const catalog = loadClassificationCatalog({}, data);
const tariffs = loadTariffCatalog(data);

test("every commercial origin and destination reaches stages 3–6 with a bound draft and no invented amount", () => {
  assert.equal(countries.length, 248);
  assert.equal(new Set(countries.map(r => r.code)).size, countries.length);
  assert.equal(countries.filter(r => r.monitored).length, countries.length);
  const candidates = new Set<string>();
  for (const { code } of countries) {
    const peer = code === "JP" ? "CN" : "JP";
    for (const [origin, destination] of [[peer, code], [code, peer]] as const) {
      const pair = selectedRoute(new URLSearchParams({ origin, destination }))!;
      const order = geographicSample(pair, now);
      const view = prepareWorkbench(order, data, tariffs, catalog, [], ledger, now);
      assert.deepEqual(view.route, [origin, destination]);
      assert.equal(view.classification.length, 1);
      if (view.classification[0]?.hs6) candidates.add(destination);
      assert.ok(view.compliance.status);
      assert.ok(destinationPublications(destination).publications.length > 0);
      assert.equal(view.pricing.total, null);
      assert.equal(view.checkoutReady, false);
      assert.equal(view.paperwork.draft.destination, destination);
      assert.equal(view.paperwork.draft.dispatch, origin);
      assert.equal(view.paperwork.draft.items[0]!.origin, origin);
      assert.equal(view.paperwork.draft.orderId, order.quote.orderId);
    }
  }
  assert.equal(candidates.size, 234);
});

test("country examples keep the local nomenclature edition and never share changes with another scenario", () => {
  const a = geographicSample({origin: "CN", destination: "CW"}, now);
  assert.equal(a.classification.context.hsEdition, "HS2017");
  assert.equal(a.classification.bindings[0]?.product.attributes.product_type, "coffee_beans");
  a.classification.bindings[0]!.product.attributes.product_type = "changed";
  assert.equal(geographicSample({origin: "CN", destination: "CW"}, now).classification.bindings[0]?.product.attributes.product_type, "coffee_beans");
  for (const query of ["origin=ZZ&destination=JP", "origin=KP&destination=US", "origin=JP&destination=AQ",
    "origin=US", "destination=US", "origin=US&destination=US", "origin=JP&origin=CN&destination=US"])
    assert.throws(() => selectedRoute(new URLSearchParams(query)), /INVALID_WORKBENCH_ROUTE/);
  assert.equal(selectedRoute(new URLSearchParams()), null);
  assert.equal(destinationPublications("AD").publications.some(r => r.role === "partial_schedule"), true);
});
