/** Offline queue. Source observations never approve a classification. */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ClassificationCatalog, loadClassificationCatalog } from "../src/classification-catalog.ts";
import { classificationSourceIssue } from "../src/classification.ts";
import { loadDataset, todayJst } from "../src/dataset.ts";
import { parseObservationLedger, type ObservationLedger } from "../src/source-observations.ts";
import type { Dataset } from "../src/types.ts";

const DAY = 86400000;
function day(value: string) {
  const ms = Date.parse(value + "T00:00:00Z");
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value)
    throw new Error("INVALID_RECHECK_DATE");
  return ms / DAY;
}

export function deadline(reviewBy: string, effectiveThrough: string, asOf: string) {
  const dueOn = reviewBy < effectiveThrough ? reviewBy : effectiveThrough;
  const days = day(dueOn) - day(asOf);
  const stage = days < 0 ? "expired" : days === 0 ? "today" : days <= 1 ? "d1"
    : days <= 3 ? "d3" : days <= 7 ? "d7" : "later";
  const checkpoints = [7, 3, 1, 0].map(n => new Date((day(dueOn) - n) * DAY).toISOString().slice(0, 10));
  return { dueOn, days, stage, checkpoints, nextCheck: checkpoints.find(d => d > asOf) ?? null };
}

export function recheckPlan(catalog: ClassificationCatalog, ledger: ObservationLedger, asOf: string) {
  const observations = Object.entries(ledger.countries);
  const partial = observations.filter(([, row]) => row.result === "incomplete");
  const recovery = partial.map(([country, row]) => {
    const reasons = [...new Set(row.failures.map(f => f.reason))].sort();
    const transient = reasons.length > 0 && reasons.every(reason =>
      /^SOURCE_(TRANSPORT_FAILED|HTTP_(408|429|500|502|503|504))$/.test(reason));
    return { country, reasons, action: transient ? "retry_with_backoff" : "review_source",
      attemptedAt: row.attemptedAt, lastComplete: row.observedAt };
  }).sort((a,b) => a.attemptedAt.localeCompare(b.attemptedAt) || a.country.localeCompare(b.country));
  const changed = new Set(observations.filter(([, r]) => r.result === "changed").map(([cc]) => cc));
  const sources = catalog.sources.map(({ id, url, reviewBy, effectiveThrough }) =>
    ({ id, url, reviewBy, effectiveThrough, ...deadline(reviewBy, effectiveThrough, asOf) }));
  const timings = new Map(sources.map(s => [s.id, s]));
  const buckets = { expired: 0, today: 0, d1: 0, d3: 0, d7: 0, later: 0 };
  for (const s of sources) buckets[s.stage as keyof typeof buckets]++;
  const grouped = new Map<string, {
    ids: string[]; ruleIds: string[]; countries: Set<string>; held: number; changedCountries: Set<string>;
  }>();
  const active: string[] = [];
  const activeRegions = new Set<string>();
  const held: string[] = [];
  for (const rule of catalog.rules) {
    // The publication register has explicit import scopes. A new scope needs an explicit policy.
    if (rule.country === "*" || rule.direction !== "import" || ["AQ", "KP"].includes(rule.country))
      throw new Error("UNSUPPORTED_RECHECK_RULE_SCOPE:" + rule.id);
    const context = { country: rule.country, date: asOf, direction: rule.direction, hsEdition: rule.hsEdition };
    const blockers = rule.sourceIds.filter(id => classificationSourceIssue(catalog.source(id)!, context, asOf));
    if (blockers.length) held.push(rule.id);
    else { active.push(rule.id); activeRegions.add(rule.country); }
    const ids = rule.sourceIds.filter(id => blockers.includes(id) || timings.get(id)!.days <= 7).sort();
    // Country-level changes are review leads only, not evidence of a changed classification source.
    if (changed.has(rule.country) && !ids.length) ids.push(...[...rule.sourceIds].sort());
    if (!ids.length) continue;
    const key = JSON.stringify(ids);
    const group = grouped.get(key) ?? { ids, ruleIds: [] as string[], countries: new Set<string>(),
      held: 0, changedCountries: new Set<string>() };
    group.ruleIds.push(rule.id);
    group.countries.add(rule.country);
    if (changed.has(rule.country)) group.changedCountries.add(rule.country);
    if (blockers.length) group.held++;
    grouped.set(key, group);
  }
  // Each rule belongs to one group. Count distinct documents, not the number of times an ID occurs.
  const queue = [...grouped.values()].map(g => {
    const docs = new Set(g.ids.map(id => timings.get(id)!.url));
    const soonest = Math.min(...g.ids.map(id => timings.get(id)!.days));
    return { ids: g.ids, ruleIds: g.ruleIds.sort(), countries: [...g.countries].sort(), held: g.held,
      changedCountries: [...g.changedCountries].sort(), soonest, documents: docs.size,
      rulesPerDocument: g.ruleIds.length / docs.size };
  }).sort((a, b) => Math.max(-1, a.soonest) - Math.max(-1, b.soonest)
      || b.rulesPerDocument - a.rulesPerDocument || b.changedCountries.length - a.changedCountries.length
      || a.ids.join(",").localeCompare(b.ids.join(",")));
  return {
    version: catalog.version, digest: catalog.digest, asOf, buckets, sources, queue,
    activeRules: active.length, activeRegions: activeRegions.size, heldRules: held.length, heldIds: held.sort(),
    observations: {
      recovery, total: observations.length, changed: [...changed].sort(),
      partial: partial.filter(([, r]) => r.partialDocuments?.length).length,
      failed: partial.filter(([, r]) => !r.partialDocuments?.length).length,
      lastAttemptUtc: observations.map(([, r]) => r.attemptedAt).sort().at(-1) ?? null,
    },
    approved: false, shippingAuthorized: false,
  };
}

type Review = { version: string; baseDigest: string; checkedOn: string; effectiveThrough: string;
  decision: string; scope: string; reviews: { id: string; reviewBy: string; evidence: string; finding: string }[] };

export const reviewPath = new URL("../monitoring/classification-review-20261221.json", import.meta.url);

export function candidateCatalog(base: ClassificationCatalog, data: Dataset, asOf: string) {
  const doc: Review = JSON.parse(readFileSync(reviewPath, "utf8"));
  if (base.digest !== doc.baseDigest || doc.decision !== "candidate_only" || day(doc.checkedOn) > day(asOf)
    || !doc.reviews.length || day(doc.effectiveThrough) < day(doc.checkedOn))
    throw new Error("RECHECK_BASE_OR_DATE_MISMATCH");
  const sources = structuredClone([...base.sources]);
  const rules = structuredClone([...base.rules]);
  const seen = new Set<string>();
  for (const row of doc.reviews) {
    const source = sources.find(s => s.id === row.id);
    if (!source || seen.has(row.id) || source.kind === "tariff_schedule" || source.hsEdition !== "HS2022"
      || day(row.reviewBy) < day(doc.checkedOn) || !row.finding || !row.evidence.startsWith("https://"))
      throw new Error("INVALID_RECHECK_EVIDENCE:" + row.id);
    seen.add(source.id);
    source.checkedOn = doc.checkedOn;
    source.effectiveFrom = doc.checkedOn; // No backfill across the gap after the previous expiry.
    source.effectiveThrough = doc.effectiveThrough;
    source.reviewBy = row.reviewBy;
    source.terms = doc.scope + row.finding;
  }
  for (const rule of rules) {
    if (!rule.sourceIds.some(id => seen.has(id))) continue;
    if (rule.nationalCode) throw new Error("NATIONAL_CODE_REQUIRES_SEPARATE_REVIEW");
    if (rule.sourceIds.includes("eu-reg-2024-3133-beanbag-shell")) {
      const checks = [
        ["fabric_finish", "thick_single_color", "厚手の単色生地ですか。"],
        ["hem", "wide_all_around", "全周に幅の広い縁がありますか。"],
        ["eyelet_positions", "corners_plus_two_each_long_side", "金属環は四隅と長辺各2個の配置ですか。"],
        ["zipper", "filling_opening", "充填用ファスナーがありますか。"],
        ["straps", "two_adjustable_matching_straps_with_end_hooks", "同じ生地で両端に金具のある調整ベルト2本を伴いますか。"],
      ] as const;
      for (const [key, value, prompt] of checks) {
        rule.requiredAttributes.push(key);
        rule.attributeConditions[key] = [value];
        rule.questions[key] = prompt;
      }
    }
  }
  return new ClassificationCatalog({ version: doc.version, sources, rules }, data);
}

export function reviewSummary(catalog: ClassificationCatalog, ledger: ObservationLedger, data: Dataset, asOf: string) {
  const plan = recheckPlan(catalog, ledger, asOf);
  const b = plan.buckets;
  const lines = [
    "### 分類根拠の再確認 " + asOf + " JST",
    "原本の一部取得 " + plan.observations.partial + "、取得失敗 " + plan.observations.failed,
    "分類の参照候補 " + plan.activeRules + "、保留 " + plan.heldRules,
    "期限超過 " + b.expired + "、当日 " + b.today + "、1日前 " + b.d1 + "、2〜3日前 " + b.d3 + "、4〜7日前 " + b.d7,
    ...plan.queue.slice(0, 3).map(g => "- " + g.ids.join(" + ") + " で " + g.ruleIds.length + "件を再確認"),
  ];
  try {
    const proposed = recheckPlan(candidateCatalog(catalog, data, asOf), ledger, asOf);
    lines.push("再審査案（未採用） " + proposed.activeRegions + "地域、" + proposed.activeRules + "候補、保留 " + proposed.heldRules);
    for (const s of proposed.sources.filter(s => s.days >= 0 && s.days <= 7))
      lines.push("- " + s.id + " 再確認まで " + s.days + " 日（" + s.dueOn + "）");
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "RECHECK_BASE_OR_DATE_MISMATCH") throw error;
    lines.push("再審査案と基準版または対象日が一致せず、比較を保留。");
  }
  return lines.join("\n\n") + "\n";
}

function main() {
  const { values } = parseArgs({ options: { observations: { type: "string" }, date: { type: "string" },
    candidate: { type: "boolean" }, "export-candidate": { type: "string" } } });
  if (!values.observations) throw new Error("OBSERVATIONS_REQUIRED");
  const date = values.date ?? todayJst(new Date());
  day(date);
  const ledger = parseObservationLedger(JSON.parse(readFileSync(values.observations, "utf8")));
  const data = loadDataset();
  const base = loadClassificationCatalog({}, data);
  const baseline = recheckPlan(base, ledger, date);
  const candidate = values.candidate || values["export-candidate"] ? candidateCatalog(base, data, date) : null;
  const plan = candidate ? recheckPlan(candidate, ledger, date) : baseline;
  if (candidate && values["export-candidate"]) {
    if (date !== todayJst(new Date())) throw new Error("EXPORT_REQUIRES_CURRENT_JST_DATE");
    if (!plan.activeRules) throw new Error("NO_CURRENT_RECHECK_CANDIDATES");
    const { version, sources, rules } = candidate;
    writeFileSync(values["export-candidate"], JSON.stringify({ version, sources, rules }) + "\n", { flag: "wx" });
  }
  const holds = new Set(plan.heldIds);
  console.log(JSON.stringify({ ...plan, candidateOnly: !!candidate, baselineDigest: base.digest,
    added: baseline.heldIds.filter(id => !holds.has(id)), removed: plan.heldIds.filter(id => !baseline.heldIds.includes(id)) }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
