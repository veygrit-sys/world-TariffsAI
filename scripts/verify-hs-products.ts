import assert from "node:assert/strict";
import { loadDataset } from "../src/dataset.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { ClassificationPreview } from "../src/classification-preview.ts";
import { searchHsProducts } from "../src/hs-products.ts";

const data = loadDataset();
const preview = new ClassificationPreview(loadClassificationCatalog({}, data), data);
const date = "2026-12-21";
const clock = new Date(date + "T00:00:00+09:00");
const aliases = new Set<string>(), codes = new Set<string>(), headings = new Set<string>();
const countryCodes: Record<string, number> = { JP: 0, US: 0, GB: 0 };
let aliasPairs = 0, aliasProducts = 0, specialized = 0, branches = 0;
function lookup(description: string, country: string, attributes: Record<string, string> = {}) {
  const result = preview.propose({
    product: { merchantId: "sample", sku: "review", revision: "1", description, attributes },
    context: { country, direction: "import", date, hsEdition: "HS2022" },
  }, clock);
  assert.equal(result.approvalGranted || result.shippingAuthorized || result.declarationAuthorized, false);
  assert.ok(result.proposal.candidates.every(c => !c.eligibleForApproval && !c.classificationConfirmed && !c.nationalCode));
  return result;
}
const { catalogSize } = searchHsProducts(new URLSearchParams());
for (let offset = 0; offset < catalogSize; offset += 100) {
  const page = searchHsProducts(new URLSearchParams({ offset: String(offset), limit: "100" }));
  for (const row of page.items) {
    codes.add(row.hs6);
    headings.add(row.heading);
    if (row.aliases.length) aliasProducts++;
    aliasPairs += row.aliases.length;
    row.aliases.forEach(a => aliases.add(a));
    for (const country of row.countries) {
      const result = lookup(row.hs6, country);
      assert.deepEqual(result.matchedHs6, [row.hs6], country + row.hs6);
      assert.ok(result.evidence.length > 0);
      countryCodes[country]!++;
    }
  }
}
assert.deepEqual(countryCodes, { JP: 5611, US: 5612, GB: 5612 });
assert.equal(codes.size, 5612);
assert.equal(headings.size, 1228);
for (const name of aliases) {
  const initial = lookup(name, "JP");
  assert.ok(initial.matchedHs6.length > 0, name);
  if (initial.proposal.catalogVersion !== "2026-12-21.hs-products.1") {
    specialized++;
    continue;
  }
  for (const q of initial.questions) {
    for (const branch of q.branches) {
      const next = lookup(name, "JP", { [q.attribute]: branch.value });
      assert.deepEqual(next.matchedHs6, branch.remainingHs6, name);
      assert.ok(next.matchedHs6.every(id => initial.matchedHs6.includes(id)), name);
      branches++;
    }
  }
}
console.log(JSON.stringify({
  date, distinctHs6: codes.size, headings: headings.size, outside0901: [...codes].filter(c => !c.startsWith("0901")).length,
  countryCodes, aliasProducts, aliasPairs, distinctSearchTerms: aliases.size,
  specializedRuleMatches: specialized, indexAnswerBranches: branches, approvalGranted: false,
}, null, 2));
