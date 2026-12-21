import { ClassificationCatalog } from "./classification-catalog.ts";
import { analyzeClassificationCandidates } from "./classification.ts";
import type { ClassificationRequest, ClassificationRule, ClassificationSource } from "./classification-types.ts";
import { namedProducts } from "./hs-products.ts";
import type { ReviewEntry } from "./reference-reviews.ts";
import type { Dataset } from "./types.ts";

export const productQuestionWindow = Object.freeze({ checkedOn: "2026-12-21", reviewBy: "2026-12-31" });
const { checkedOn, reviewBy } = productQuestionWindow;
const prompts: Record<string, string> = {
  hs_heading: "輸入する品物の種類・用途はどれに当たりますか。除外条件も確認してください。",
  hs_group: "原料・製法・構造などの条件に合うグループを選んでください。",
  hs_detail: "仕様書と照らし合わせ、品目の条件に合うものを選んでください。",
};

/** Constrain exact name/code matches to the published heading and its subdivisions.
 * This is a query-specific HS6 catalog. It cannot contain a national tariff line.
 */
export function productPreview(request: ClassificationRequest, data: Dataset, now: Date) {
  const { product, context } = request;
  const { country, hsEdition, direction } = context;
  if (!["JP", "US", "GB"].includes(country) || hsEdition !== "HS2022" || direction !== "import" ||
      product.description.length > 100 || Object.keys(product.attributes).some(k => !Object.hasOwn(prompts, k))) return;
  const rows = namedProducts(product.description, country);
  // Broad terms are better explored through the paginated index.
  if (!rows.length || rows.length > 30) return;
  const sources: ClassificationSource[] = [], rules: ClassificationRule[] = [];
  const reviews = new Map<string, ReviewEntry>();
  for (const row of rows) {
    const { hs6, pathJa } = row;
    const id = "hs2022-" + country.toLowerCase() + "-" + hs6;
    const title = pathJa.join(" ／ ");
    const findingJa = country + "の公表表で先頭6桁を確認。品名はHS2022の参照用です。国別の細分や除外条件は税関資料を確認してください。";
    const evidence = [{ url: row.sourceUrl, section: "第" + row.heading + "項・" + hs6 }];
    if (country === "US" && hs6 !== "271600")
      evidence.unshift({ url: "https://hts.usitc.gov/search?query=" + row.heading + "." + hs6.slice(4), section: "USITC HTS " + hs6 });
    if (country === "GB")
      evidence.unshift({ url: "https://www.trade-tariff.service.gov.uk/headings/" + row.heading, section: "UK Trade Tariff " + row.heading });
    reviews.set(id, { id, decision: "verified", checkedOn, reviewBy, findingJa, evidence });
    sources.push({ id, title, url: evidence[0]!.url, kind: "hs_nomenclature", countries: [country], direction, hsEdition,
      checkedOn, reviewBy, effectiveFrom: checkedOn, effectiveThrough: reviewBy, terms: findingJa });
    const requiredAttributes = pathJa.length === 3 ? ["hs_heading", "hs_group", "hs_detail"]
      : pathJa.length === 2 ? ["hs_heading", "hs_detail"] : ["hs_heading"];
    rules.push({ id, title, country, direction, hsEdition, hs6, keywords: [product.description], requiredAttributes,
      attributeConditions: Object.fromEntries(requiredAttributes.map((k, i) => [k, [pathJa[i]!]])),
      questions: Object.fromEntries(requiredAttributes.map(k => [k, prompts[k]!])),
      sourceIds: [id], rationale: "品名・検索別名または番号の一致から提示した参考候補です。項と各細分の条件を順に確認してください。" });
  }
  const catalog = new ClassificationCatalog({ version: "2026-12-21.hs-products.1", sources, rules }, data);
  return { analysis: analyzeClassificationCandidates(request, catalog, data, now, "description"), reviews };
}
