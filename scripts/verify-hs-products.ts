import assert from "node:assert/strict";
import { loadDataset } from "../src/dataset.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { ClassificationPreview } from "../src/classification-preview.ts";
import { namedProducts, searchHsProducts } from "../src/hs-products.ts";

const data = loadDataset();
const preview = new ClassificationPreview(loadClassificationCatalog({}, data), data);
const date = "2026-12-21";
const clock = new Date(date + "T00:00:00+09:00");
const aliases = new Map<string, Set<string>>(), codes = new Set<string>(), headings = new Set<string>();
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
    for (const name of row.aliases) {
      const ids = aliases.get(name) ?? new Set<string>();
      ids.add(row.hs6);
      aliases.set(name, ids);
    }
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
assert.equal(aliasProducts, codes.size);
let checkedTerms = 0;
for (const [name, ids] of aliases) {
  for (const country of Object.keys(countryCodes)) {
    const intended = [...ids].filter(c => c !== "271600" || country !== "JP");
    const index = namedProducts(name, country).map(r => r.hs6);
    const initial = lookup(name, country);
    if (!intended.length) {
      assert.deepEqual(index, []);
      assert.deepEqual(initial.matchedHs6, []);
      continue;
    }
    checkedTerms++;
    const context = country + " " + name;
    assert.ok(intended.every(code => index.includes(code)), context + " " + intended);
    assert.ok(initial.matchedHs6.length && initial.matchedHs6.every(c => index.includes(c)),
      context + " expected " + index + " found " + initial.matchedHs6);
    if (initial.proposal.catalogVersion !== "2026-12-21.hs-products.1") {
      specialized++;
      continue;
    }
    assert.deepEqual(initial.matchedHs6, index, context);
    // Exercise all first-answer branches once per term, including US-only coverage.
    if (country !== (ids.has("271600") ? "US" : "JP")) continue;
    for (const q of initial.questions) {
      for (const branch of q.branches) {
        const next = lookup(name, country, { [q.attribute]: branch.value });
        assert.deepEqual(next.matchedHs6, branch.remainingHs6, context);
        assert.ok(next.matchedHs6.every(id => initial.matchedHs6.includes(id)), context);
        branches++;
      }
    }
  }
}
const publicationCounts: Record<string, number> = {};
for (const market of ["JP","US","GB"] as const) {
  let seen = 0;
  for (let offset = 0; offset < countryCodes[market]!; offset += 100) {
    const page = searchHsProducts(new URLSearchParams({ market, offset: String(offset), limit: "100" }));
    assert.equal(page.total, countryCodes[market]!);
    for (const item of page.items) {
      seen++;
      assert.equal(item.publication!.market, market);
      assert.ok(item.publication!.numbers.length > 0);
      for (const q of item.publication!.numbers) {
        const label = market + q.length;
        publicationCounts[label] = (publicationCounts[label] ?? 0) + 1;
        const result = searchHsProducts(new URLSearchParams({ market, q }));
        assert.equal(result.total, 1);
        assert.equal(result.items[0]!.hs6, item.hs6);
        assert.deepEqual(result.items[0]!.publication!.numbers, [q]);
        assert.equal(result.classificationConfirmed || result.declarationAuthorized, false);
      }
    }
  }
  assert.equal(seen, countryCodes[market]);
}
assert.deepEqual(publicationCounts, { JP9: 9650, US8: 11414, US10: 19831, GB10: 23791 });
console.log(JSON.stringify({
  date, distinctHs6: codes.size, headings: headings.size, outside0901: [...codes].filter(c => !c.startsWith("0901")).length,
  countryCodes, aliasProducts, aliasPairs, distinctSearchTerms: aliases.size,
  checkedTermsByCountry: checkedTerms, publicationCounts,
  specializedRuleMatches: specialized, indexAnswerBranches: branches, approvalGranted: false,
}, null, 2));
