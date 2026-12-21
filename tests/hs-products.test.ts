import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import { createHandler } from "../src/http.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { ClassificationPreview } from "../src/classification-preview.ts";
import { searchHsProducts } from "../src/hs-products.ts";
import { data } from "./helpers.ts";

const now = new Date("2026-12-21T00:00:00+09:00");
const base = loadClassificationCatalog({}, data);
const preview = new ClassificationPreview(base, data);
const search = (q: string, more: Record<string, string> = {}) => searchHsProducts(new URLSearchParams({ q, ...more }));
const input = (description: string, country = "JP", attributes: Record<string,string> = {}) => ({
  product: { merchantId: "sample", sku: "T1", revision: "1", description, attributes },
  context: { country, direction: "import", hsEdition: "HS2022", date: "2026-12-21" },
});

test("the HS2022 index pages through every six-digit identity and never treats a heading or residual bucket as a product", () => {
  const result = search("");
  assert.equal(result.chapters.length, 96);
  assert.equal(result.chapters.reduce((n, c) => n + c.count, 0), 5612);
  const codes: string[] = [];
  for (let offset = 0; offset < result.total; offset += 100) {
    for (const row of search("", { offset: String(offset), limit: "100" }).items) {
      assert.equal(row.heading, row.hs6.slice(0, 4));
      assert.ok(row.aliases.length > 0);
      assert.deepEqual(search(row.hs6).items, [row]);
      assert.equal(row.pathJa.length, row.pathEn.length);
      assert.ok(row.pathJa.every(Boolean) && row.pathEn.every(Boolean));
      assert.deepEqual(row.countries, row.hs6 === "271600" ? ["US", "GB"] : ["JP", "US", "GB"]);
      codes.push(row.hs6);
    }
  }
  assert.deepEqual(codes, [...new Set(codes)].sort());
  assert.equal(codes.length, 5612);
  assert.equal(new Set(codes.map(c => c.slice(0,4))).size, 1228);
  assert.equal(codes.filter(c => !c.startsWith("0901")).length, 5607);
  assert.equal(search("999999").total, 0);
  assert.equal(search("080270").items[0]!.pathEn.at(-1), "Kola nuts (Cola spp.)");
  assert.equal(search("842489").items[0]!.pathEn.at(-1), "Other");
  assert.equal(search("610819").items[0]!.pathEn.length, 3);
});

test("normalized names, chapter filters and leading zeros preserve scope and cached data", () => {
  for (const [q, code] of [
    ["スマホ", "851713"], ["ノートＰＣ", "847130"], ["Tシャツ", "610910"], ["イヤホン", "851830"],
    ["自転車", "871200"], ["ぬいぐるみ", "950300"], ["香水", "330300"], ["０１.０１.２１", "010121"],
    ["８５１７．１３", "851713"], ["蒸留水", "285390"], ["USB flash drive", "852351"],
  ] as const) assert.equal(search(q).items[0]?.hs6, code, q);
  assert.deepEqual(search("6109").items.map(x => x.hs6), ["610910","610990"]);
  assert.equal(search("851713", { chapter: "61" }).total, 0);
  assert.equal(search("Tシャツ", { chapter: "61" }).total, 2);
  const first = search("851713");
  first.items[0]!.aliases.length = 0;
  first.chapters[0]!.count = 0;
  assert.ok(search("851713").items[0]!.aliases.includes("スマホ"));
  assert.ok(search("").chapters[0]!.count > 0);
  for (const q of ["q=1&q=2","chapter=77","chapter=98","offset=-1","limit=101","limit=1e1",
    "date=2026-12-21","q=8517.13.00","q=001","q=%00","q=" + "A".repeat(101)])
    assert.throws(() => searchHsProducts(new URLSearchParams(q)));
});

test("guided product terms expose actual alternatives while keeping scope, constraints and review dates", () => {
  for (const country of ["JP","US","GB"]) {
    const r = preview.propose(input("Tシャツ", country), now);
    assert.deepEqual(r.matchedHs6, ["610910","610990"]);
    const q = r.questions[0]!;
    assert.equal(q.attribute, "hs_detail");
    assert.equal(q.guaranteedReduction, 1);
    for (const branch of q.branches) {
      const next = preview.propose(input("Tシャツ", country, { [q.attribute]: branch.value }), now);
      assert.deepEqual(next.matchedHs6, branch.remainingHs6);
      assert.equal(next.proposal.candidates[0]!.nationalCode, null);
      assert.equal(next.proposal.candidates[0]!.eligibleForApproval, false);
      assert.equal(next.approvalGranted || next.declarationAuthorized || next.shippingAuthorized, false);
    }
    assert.deepEqual(preview.propose(input("Tシャツ", country, { hs_detail: "不一致" }), now).matchedHs6, []);
    assert.deepEqual(preview.propose(input("スマホ", country), now).matchedHs6, ["851713"]);
  }
  for (const country of ["AU", "KP", "AQ", "MG", "CV"])
    assert.deepEqual(preview.propose(input("851713", country), now).matchedHs6, []);
  for (const patch of [{ hsEdition: "HS2017" }, { direction: "export" }, { date: "2026-12-20" }]) {
    const x = input("スマホ");
    Object.assign(x.context, patch);
    assert.deepEqual(preview.propose(x, now).matchedHs6, []);
  }
  assert.deepEqual(preview.propose(input("271600"), now).matchedHs6, []);
  assert.deepEqual(preview.propose(input("271600", "US"), now).matchedHs6, ["271600"]);
  for (const t of [new Date(+now - 1), new Date("2026-12-31T15:00:00Z")]) {
    const r = preview.propose(input("851713"), t);
    assert.deepEqual(r.matchedHs6, []);
    assert.deepEqual(r.evidence, []);
  }
});

test("all 24 previously held examples must pass their own country and edition checks", () => {
  const restored = ["AE","VC","DO","LA","KM","SD","CV","MG"];
  let hits = 0, alternatives = 0;
  for (const country of restored) {
    const rules = base.rules.filter(rule => rule.country === country);
    assert.equal(rules.length, 3);
    for (const rule of rules) {
      const x = input(rule.keywords[0]!, country,
        Object.fromEntries(Object.entries(rule.attributeConditions).map(([key, values]) => [key, values[0]!])));
      x.context.hsEdition = rule.hsEdition;
      const r = preview.propose(x, now);
      assert.ok(r.matchedHs6.includes(rule.hs6));
      assert.ok(rule.sourceIds.every(id => r.evidence.some(e => e.id === id && e.evidence.length > 0)));
      if (country === "SD") assert.match(r.evidence[0]!.findingJa, /2017年3月/);
      if (country === "AE") assert.ok(r.evidence.every(e => !e.evidence[0]!.url.endsWith(".xlsx")));
      if (country === "CV" || country === "MG") {
        const pending = r.evidence.filter(e => "pendingOriginalUrl" in e);
        assert.equal(pending.length, 1);
        assert.equal(Reflect.get(pending[0]!, "pendingOriginalUrl"), base.source(pending[0]!.id)!.url);
        assert.ok(pending[0]!.evidence.some(e => new URL(e.url).hostname === "www.wcoomd.org"));
        assert.ok(pending[0]!.evidence.some(e => new URL(e.url).hostname ===
          (country === "CV" ? "boe.incv.cv" : "cnlegis.gov.mg")));
        assert.equal(r.approvalGranted || r.declarationAuthorized || r.shippingAuthorized, false);
        assert.deepEqual(preview.propose({ ...x, product: { ...x.product,
          attributes: { ...x.product.attributes, form: "powder" } } }, now).matchedHs6, []);
        assert.deepEqual(preview.propose(x, new Date("2026-12-28T15:00:00Z")).matchedHs6, []);
        alternatives++;
      }
      hits++;
      assert.deepEqual(preview.propose(x, new Date(+now - 1)).matchedHs6, []);
      assert.deepEqual(preview.propose(x, new Date("2026-12-31T15:00:00Z")).matchedHs6, []);
    }
  }
  assert.deepEqual([hits, alternatives], [24, 6]);
});

test("authenticated product search checks parameters and returns the documented shape", async () => {
  const apiKey = "hs-products-reference-service-test";
  const api = createHandler({ dataset:data, apiKey, classificationCatalog:base, now:()=>now });
  const path = "/v1/classification/products";
  const call = (query: string, method = "GET", key = apiKey) => api(new Request("http://localhost" + path + query,
    {method, headers:{ authorization: "Bearer " + key }}), {peer: "127.0.0.1"});
  assert.equal((await call("", "GET", "bad")).status, 401);
  assert.equal((await call("", "POST")).status, 405);
  assert.equal((await call("?country=US")).status, 400);
  const response = await call("?q=851713");
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result, search("851713"));
  const spec = JSON.parse(readFileSync(new URL("../docs/openapi.json", import.meta.url), "utf8"));
  const ajv = new Ajv({ strict: true });
  (addFormatsModule as unknown as (instance: Ajv) => void)(ajv);
  const check = ajv.compile(spec.paths[path].get.responses[200].content["application/json"].schema);
  assert.ok(check(result), JSON.stringify(check.errors));
  const jp = await call("?market=JP&q=6109.10-020");
  assert.equal(jp.status, 200);
  assert.ok(check(await jp.json()), JSON.stringify(check.errors));
  assert.equal((await call("?market=US&q=6109.10-020")).status, 400);
});

test("national publication lookup requires a matching market, full number and actual published suffix", () => {
  for (const [market, input, number] of [
    ["JP", "６１０９．１０－０１０", "610910010"], ["JP", "851713000", "851713000"],
    ["US", "6109.10.00.04", "6109100004"], ["US", "9102.11.10", "91021110"],
    ["GB", "6109 10 00 90", "6109100090"],
  ]) {
    const row = search(input!, { market: market! }).items[0]!;
    assert.equal(row.hs6, number!.slice(0, 6));
    assert.deepEqual(row.publication!.numbers, [number]);
    assert.equal(row.publication!.market, market);
    assert.equal(row.publication!.url.startsWith("https://"), true);
  }
  assert.equal(search("610910").items[0]!.publication, undefined);
  const first = search("610910", { market: "JP" }).items[0]!.publication!;
  assert.deepEqual(first.numbers, ["610910010", "610910020"]);
  first.numbers.length = 0;
  assert.equal(search("610910", { market: "JP" }).items[0]!.publication!.numbers.length, 2);
  assert.equal(search("271600", { market: "JP" }).total, 0);
  assert.equal(search("610910000", { market: "JP" }).total, 0);
  assert.equal(search("9102111000", { market: "US" }).total, 0);
  assert.equal(search("6109100004", { market: "GB" }).total, 0);
  for (const q of ["0302410010", "0210993910"])
    assert.equal(search(q, { market: "GB" }).total, 0);
  assert.deepEqual(search("030241", { market: "GB" }).items[0]!.publication!.numbers, ["0302410000"]);
  assert.equal(search("610910010", { market: "JP", chapter: "62" }).total, 0);
  for (const q of ["market=US&market=GB", "market=DE", "market=JP&q=85171300", "q=610910010",
    "market=US&q=6109.1.00004", "market=JP&q=610910010-", "market=GB&q=61091000"])
    assert.throws(() => searchHsProducts(new URLSearchParams(q)));
  assert.deepEqual(preview.propose(input("610910010"), now).matchedHs6, []);
});

test("ambiguous fabric, proportions and shipment mass never imply a single product detail", () => {
  for (const name of ["半袖Tシャツ","ロンT","티셔츠","Ｔ シャツ","速乾Tシャツ"])
    assert.deepEqual(preview.propose(input(name), now).matchedHs6, ["610910","610990"]);
  for (const name of ["抹茶","煎茶","thé vert"])
    assert.deepEqual(preview.propose(input(name), now).matchedHs6, ["090210","090220"]);
  for (const name of ["緑茶合計4kg", "紅茶1包装－3kg", "緑茶1包装0g", "抹茶1包装3000mg", "緑茶1包装3kg×2",
    "綿50%の半袖Tシャツ", "綿100%ではないTシャツ", "スマートフォン用ダミーケース"])
    assert.deepEqual(preview.propose(input(name), now).matchedHs6, [], name);
  const next = preview.propose(input("緑茶1包装3000g", "JP", { hs_detail: "不一致" }), now);
  assert.deepEqual(next.matchedHs6, []);
});

test("a substring like mug in tuna or coffee in an extract cannot replace a precise product name", () => {
  for (const [market, description, hs6] of [
    ["US", "活クロマグロ", "030194"], ["US", "生鮮キハダマグロ", "030232"],
    ["GB", "コーヒー抽出物", "210111"], ["GB", "coffee extract", "210111"],
  ] as const) {
    const found = preview.propose(input(description, market), now);
    assert.deepEqual(found.matchedHs6, [hs6]);
    assert.equal(found.approvalGranted || found.shippingAuthorized || found.declarationAuthorized, false);
    assert.deepEqual(preview.propose(input(description, market), new Date("2027-01-01")).matchedHs6, []);
  }
  assert.ok(preview.propose(input("マグ", "US"), now).matchedHs6.includes("691200"));
});

test("50 targeted product queries rank as expected and preserve every expected branch", () => {
  const cases: {q:string; hs6:string[]; previousTop: string|null; previousExact: string[]}[] =
    JSON.parse(readFileSync(new URL("fixtures/hs-queries-20261221.json", import.meta.url), "utf8"));
  assert.equal(cases.length, 50);
  for (const { q, hs6 } of cases) {
    assert.ok(hs6.includes(search(q).items[0]!.hs6), q);
    assert.deepEqual(preview.propose(input(q), now).matchedHs6, hs6, q);
  }
});
