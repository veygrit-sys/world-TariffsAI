import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import { ClassificationCatalog, loadClassificationCatalog } from "../src/classification-catalog.ts";
import { ClassificationPreview } from "../src/classification-preview.ts";
import { proposeClassification } from "../src/classification.ts";
import { loadReferenceReviews, reviewedReference } from "../src/reference-reviews.ts";
import { customsFeeReferences } from "../src/customs-fees.ts";
import { importControlReferences } from "../src/import-controls.ts";
import { createDataReviewReport } from "../src/data-review.ts";
import { createHandler } from "../src/http.ts";
import { loadTariffCatalog } from "../src/tariffs.ts";
import { planCustoms } from "../src/customs-plan.ts";
import { worldDirection } from "../src/world-directions.ts";
import { data, shipment } from "./helpers.ts";

const base = loadClassificationCatalog({}, data);
const tariffs = loadTariffCatalog(data);
const read = (file: string) => JSON.parse(readFileSync(new URL("../" + file, import.meta.url), "utf8"));
const reviews = read("data/classification-reviews.json");
const coffee = read("examples/coffee-review.json");
const preview = new ClassificationPreview(base, data);
const date = "2026-12-21";
const now = new Date("2026-12-20T15:00:00Z");
const last = new Date("2026-12-31T14:59:59.999Z");
const expired = new Date("2026-12-31T15:00:00Z");

test("dated fee and control reviews do not backfill, alter rates or accept changed records", () => {
  const rows = [...data.customsFeeReferences!, ...data.importControlReferences!];
  assert.equal(rows.length, 38);
  assert.equal(data.referenceReviews!.length, rows.length);
  assert.equal(data.referenceReviews!.filter(r => r.corrected).length, 17);
  for (const row of rows) {
    const checked = data.referenceReviews!.find(r => r.id === row.id)!;
    assert.deepEqual(reviewedReference(data, row, "2026-11-12", "2026-11-12"), row);
    assert.equal(reviewedReference(data, row, "2026-12-20", date), null);
    assert.equal(reviewedReference(data, row, date, "2026-12-20"), null);
    assert.equal(reviewedReference(data, row, "2027-01-01", date), null);
    assert.equal(reviewedReference(data, row, date, "2027-01-01"), null);
    const active = reviewedReference(data, row, date, date);
    if (checked.decision === "hold") {
      assert.equal(active, null); continue;
    }
    assert.ok(active && active.referenceFrom === date && active.referenceThrough === "2026-12-31");
    assert.ok(reviewedReference(data, row, "2026-12-29", "2026-12-31"));
    assert.deepEqual(active.sources.map(s => s.url), checked.evidence.map(s => s.url));
    if ("terms" in row) {
      assert.ok("terms" in active);
      assert.deepEqual(active.terms, row.terms);
      assert.equal(active.currency, row.currency);
    }
    assert.equal(reviewedReference(data, { ...row, countries: ["XX"] }, date, date), null);
    for (const [key, value] of Object.entries(checked.corrected ?? {}))
      assert.deepEqual(Reflect.get(active, key), value);
  }
  const source = data.referenceReviews![0]!;
  for (const invalid of [[source, source], [{ ...source, baseSha256: "0".repeat(64) }],
    [{ ...source, corrected: { terms: { amount: "0" } } }], [{ ...source, reviewBy: "2026-02-30" }],
    [{ ...source, evidence: [{ url: "http://example.org", section: "1" }] }]])
    assert.throws(() => loadReferenceReviews(data, invalid));
});

test("country directions and customs plans consume the right version without charging the fee", () => {
  assert.equal(customsFeeReferences(data, "US", date).length, 8);
  const nz = importControlReferences(data, "NZ", date);
  assert.equal(nz.length, 3);
  assert.ok(nz.some(r => r.id === "nz_tsw_import" && JSON.stringify(r).includes("以上")));
  assert.equal(importControlReferences(data, "ZA", date).some(r => r.id === "za_itac_petroleum"), false);
  const direction = { originCountry: "JP", destinationCountry: "CA", date };
  assert.equal(worldDirection(direction, data, tariffs, now).destinationFeeReferences.length, 1);
  assert.equal(worldDirection(direction, data, tariffs, expired).destinationFeeReferences.length, 0);
  const input = { shipment: shipment({ destinationCountry: "CA", importDate: date, currency: "CAD", transport: "post" }) };
  const plan = planCustoms(input, data, tariffs, now);
  assert.deepEqual(plan.feeReferences.map(r => r.id), ["ca_post_handling"]);
  assert.equal(plan.checkout.shippingAuthorized, false);
  assert.equal(planCustoms(input, data, tariffs, expired).feeReferences.length, 0);
  const overdue = (time: Date) => createDataReviewReport(data, { now: time }).referenceCoverage!.warnings
    .filter(row => row.status === "expired").length;
  assert.deepEqual([overdue(now), overdue(last), overdue(expired)], [1, 1, 38]);
});

test("a new hold immediately blocks a reviewed interval and is not silently replaced by the old decision", () => {
  const entry = data.referenceReviews![0]!;
  const later = { ...entry, checkedOn: "2026-12-23", decision: "hold" as const, reviewBy: null };
  const copy = { ...data, referenceReviews: loadReferenceReviews(data, [later, entry]) };
  const fee = data.customsFeeReferences![0]!;
  assert.ok(reviewedReference(copy, fee, date, date));
  assert.equal(reviewedReference(copy, fee, date, "2026-12-24"), null);
});

test("unseen evidence and excluded routes do not yield HS6 results", () => {
  assert.equal(preview.propose(coffee, new Date(+now - 1)).proposal.candidates.length, 0);
  assert.equal(preview.propose(coffee, last).proposal.candidates.length, 3);
  assert.equal(preview.propose(coffee, expired).proposal.candidates.length, 0);
  assert.equal(proposeClassification(coffee, base, data, now).candidates.length, 0);
  for (const change of [{ date: "2026-12-20" }, { date: "2027-01-01" }, { country: "KP" },
    { country: "AQ" }, { hsEdition: "HS2017" }, { direction: "export" }]) {
    const p = preview.propose({ ...coffee, context: { ...coffee.context, ...change } }, now);
    assert.deepEqual(p.proposal.candidates, []);
    assert.deepEqual(p.evidence, []);
  }
  assert.throws(() => new ClassificationPreview(base, data, { ...reviews, baseDigest: "bad" }), /MISMATCH/);
  assert.throws(() => new ClassificationPreview(base, data, { ...reviews, entries: [...reviews.entries, reviews.entries[0]] }), /INVALID_PREVIEW_SOURCE/);
});

test("question branches count unique HS6 choices, never assume missing product attributes", () => {
  const product = structuredClone(coffee);
  product.product.attributes = {};
  const initial = preview.propose(product, now);
  assert.equal(initial.proposal.candidates.length, 3);
  assert.equal(initial.questions[0]!.guaranteedReduction, 1);
  assert.equal(initial.questions.at(-1)!.guaranteedReduction, 0);
  for (const question of initial.questions)
    for (const branch of question.branches) {
      product.product.attributes = { [question.attribute]: branch.value };
      const actual = preview.propose(product, now).proposal.candidates.map(c => c.hs6).sort();
      assert.deepEqual(branch.remainingHs6, actual);
    }
  product.product.attributes = { ...coffee.product.attributes, processing: "roasted", decaffeination: "decaffeinated" };
  const selected = preview.propose(product, now);
  assert.deepEqual(selected.proposal.candidates.map(c => c.hs6), ["090122"]);
  assert.deepEqual(selected.questions, []);
  product.product.attributes.composition = "added_sugar";
  assert.equal(preview.propose(product, now).proposal.candidates.length, 0);
});

test("all bundled rules have consistent availability and contradictory examples stay unconfirmed", () => {
  const coverage = preview.coverage(now);
  const eligible = new Set<string>(reviews.entries.filter((r: {decision:string}) => r.decision === "verified")
    .map((r: {id:string}) => r.id));
  let hits = 0;
  for (const rule of base.rules) {
    const attributes = Object.fromEntries(Object.entries(rule.attributeConditions).map(([k, vs]) => [k, vs[0]!]));
    const request = { product: { ...coffee.product, description: rule.keywords[0], attributes },
      context: { ...coffee.context, country: rule.country, hsEdition: rule.hsEdition } };
    const known = rule.sourceIds.every(id => eligible.has(id));
    const response = preview.propose(request, now);
    const hit = response.proposal.candidates.find(candidate => candidate.ruleId === rule.id);
    assert.equal(!!hit, known, rule.id);
    if (!hit) continue;
    hits++;
    assert.equal(response.approvalGranted || response.shippingAuthorized || response.declarationAuthorized, false);
    assert.equal(hit.classificationConfirmed || hit.eligibleForApproval, false);
    assert.equal(hit.nationalCode, null);
    assert.ok(hit.sourceIds.every(id => response.evidence.some(e => e.id === id)));
    if (rule.id === "jp-cellulose-filter-hs6") assert.ok(hit.missingAttributes.includes("sheet_dimensions"));
    if (rule.sourceIds.includes("eu-reg-2024-3133-beanbag-shell")) assert.ok(hit.missingAttributes.includes("straps"));
    const key = Object.keys(rule.attributeConditions)[0]!;
    attributes[key] = "contradictory";
    assert.equal(preview.propose(request, now).proposal.candidates.some(c => c.ruleId === rule.id), false, rule.id);
  }
  assert.equal(hits, coverage.availableRules);
  assert.equal(coverage.queue.reduce((sum, g) => sum + g.ruleCount, 0), coverage.heldRules);
  assert.equal(coverage.heldRules + hits, 664);
  assert.equal(coverage.totalSources, 271);
  assert.equal(reviews.entries.length, coverage.totalSources);
  assert.equal(coverage.availableSources, 271);
  assert.equal(coverage.availableRules, 664);
  assert.equal(coverage.countries.length, 234);
  const doc = structuredClone(reviews);
  const mg = doc.entries.find((e: {id:string}) => e.id.startsWith("mg-customs-"));
  mg.evidence = mg.evidence.slice(0, 1);
  assert.throws(() => new ClassificationPreview(base, data, doc), /INVALID_ALTERNATIVE_EVIDENCE/);
  delete mg.pendingOriginalUrl;
  Object.assign(mg, { decision: "hold", reviewBy: null, findingJa: "マダガスカルの原表を再確認" });
  const held = new ClassificationPreview(base, data, doc).coverage(now, "MG");
  assert.equal(held.availableRules, 0);
  assert.match(held.queue[0]!.reasons[0]!.messageJa, /マダガスカル/);
  assert.match(preview.coverage(new Date(+now - 1), "LA").queue[0]!.reasons[0]!.messageJa, /記録がありません/);
  assert.match(preview.coverage(expired, "AU").queue[0]!.reasons[0]!.messageJa, /確認期限/);
  assert.equal(preview.coverage(new Date("2027-02-01")).availableRules, 0);
});

test("preview API authenticates, validates requests, rejects foreign catalogs and matches its OpenAPI responses", async () => {
  const apiKey = "example-customs-service-key-for-preview";
  const handler = createHandler({ dataset: data, apiKey, classificationCatalog: base, now: () => now });
  const call = async (url: string, payload?: unknown, key = apiKey, service = handler) => service(
    new Request("http://localhost" + url, {
      method: payload === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    }), { peer: "127.0.0.1" });
  const post = "/v1/classification/preview", get = "/v1/review/coverage";
  assert.equal((await call(get, undefined, "bad")).status, 401);
  assert.equal((await call(post)).status, 405);
  assert.equal((await call(get, coffee)).status, 405);
  for (const query of ["?country=AU&country=AU", "?country=XX", "?country=KP", "?date=2026-12-21"])
    assert.equal((await call(get + query)).status, 400);
  assert.equal((await call(post, { ...coffee, address: "unexpected" })).status, 400);
  const foreign = new ClassificationCatalog({ version: "custom", rules: [], sources: [] }, data);
  assert.equal((await call(post, coffee, apiKey, createHandler({ dataset: data, apiKey, classificationCatalog: foreign }))).status, 409);
  const alternative = { ...coffee, context: { ...coffee.context, country: "MG" } };
  const spec = read("docs/openapi.json");
  for (const [path, method, payload, expected] of [
    [post, "post", coffee, preview.propose(coffee, now)],
    [post, "post", alternative, preview.propose(alternative, now)],
    [get, "get", undefined, preview.coverage(now, "AU")],
    [get, "get", undefined, preview.coverage(now, "MG")],
  ] as const) {
    const result = await call("country" in expected ? get + "?country=" + expected.country : post, payload);
    assert.equal(result.status, 200);
    const output = await result.json();
    assert.deepEqual(output, expected);
    const schema = spec.paths[path][method].responses[200].content["application/json"].schema;
    if (method === "post") schema.properties.proposal = spec.components.schemas.ClassificationProposal;
    const ajv = new Ajv({ strict: true });
    (addFormatsModule as unknown as (instance: Ajv) => void)(ajv);
    const validate = ajv.compile(schema);
    assert.ok(validate(output), JSON.stringify(validate.errors));
  }
});

test("every first answer in the bundled examples filters the search without introducing new products", () => {
  const visited = new Set<string>();
  let branches = 0;
  for (const rule of base.rules) {
    const product = { ...coffee.product, description: rule.keywords[0], attributes: {} };
    const input = { product, context: { ...coffee.context, country: rule.country, hsEdition: rule.hsEdition } };
    const key = JSON.stringify(input);
    if (visited.has(key)) continue;
    visited.add(key);
    const initial = preview.propose(input, now);
    for (const q of initial.questions) {
      for (const branch of q.branches) {
        const actual = preview.propose({ ...input,
          product: { ...product, attributes: { [q.attribute]: branch.value } },
        }, now);
        const codes = actual.matchedHs6;
        assert.deepEqual(codes, branch.remainingHs6, rule.id + "/" + q.attribute + "/" + branch.value);
        assert.ok(codes.every(code => initial.matchedHs6.includes(code)));
        assert.ok(actual.proposal.candidates.every(c => codes.includes(c.hs6)));
        assert.equal(actual.proposal.candidates.length, Math.min(3, codes.length));
        branches++;
      }
    }
  }
  assert.equal(visited.size, 322);
  assert.equal(branches, 2434);
});
