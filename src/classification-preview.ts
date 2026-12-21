import { exactAliasScope } from "./hs-products.ts";
import { productPreview } from "./product-preview.ts";
import { readFileSync } from "node:fs";
import { ClassificationCatalog } from "./classification-catalog.ts";
import { analyzeClassificationCandidates, classificationSourceIssue, parseClassificationRequest } from "./classification.ts";
import type { ClassificationRule } from "./classification-types.ts";
import { dataDirectory, todayJst } from "./dataset.ts";
import { latestReview, validateReview, type ReviewEntry } from "./reference-reviews.ts";
import { InputError } from "./schema.ts";
import type { Dataset } from "./types.ts";

type CandidateReview = ReviewEntry & { pendingOriginalUrl?: string };

interface PreviewDocument {
  version: string;
  baseDigest: string;
  decision: "candidate_only";
  entries: CandidateReview[];
}

const additionalConditions: Record<string, readonly [string, string, string][]> = {
  "eu-reg-2024-3133-beanbag-shell": [
    ["fabric_finish", "thick_single_color", "厚手の単色生地ですか。"],
    ["hem", "wide_all_around", "全周に幅の広い縁がありますか。"],
    ["eyelet_positions", "corners_plus_two_each_long_side", "金属環は四隅と長辺各2個の配置ですか。"],
    ["zipper", "filling_opening", "充填用ファスナーがありますか。"],
    ["straps", "two_adjustable_matching_straps_with_end_hooks", "同じ生地で両端に金具のある調整ベルト2本を伴いますか。"],
  ],
  "jp-ruling-cellulose-filter-2024": [
    ["sheet_dimensions", "square_side_over_36cm", "展開すると事前教示と同じ一辺36cm超の正方形ですか。"],
  ],
};

// Count distinct codes, not the number of supporting rules. Missing constraints are wildcards.
// Minimize the largest number of codes left by any documented answer, then the sum of squares.
export function prioritizeQuestions(analysis: ReturnType<typeof analyzeClassificationCandidates>) {
  const ranks = analysis.proposal.questions.map((question, order) => {
    const { attribute } = question;
    const alternatives = analysis.rankedCandidates.map(({ rule }) => ({
      hs6: rule.hs6, values: rule.attributeConditions[attribute]?.map(v => v.normalize("NFKC").trim().replace(/\s+/gu, " ")),
    }));
    const options = [...new Set(alternatives.flatMap(x => x.values ?? []))].sort();
    const branches = options.map(value => ({
      value, remainingHs6: [...new Set(alternatives.filter(x => !x.values || x.values.includes(value)).map(x => x.hs6))].sort(),
    }));
    const initial = new Set(alternatives.map(x => x.hs6)).size;
    const worst = branches.length ? Math.max(...branches.map(b => b.remainingHs6.length)) : initial;
    const squares = branches.reduce((n, b) => n + b.remainingHs6.length ** 2, 0);
    return { ...question, branches, guaranteedReduction: initial - worst,
      score: branches.length ? squares / branches.length : initial ** 2, order };
  });
  return ranks.sort((a, b) => b.guaranteedReduction - a.guaranteedReduction || a.score - b.score || a.order - b.order)
    .map(({ score, order, ...question }) => question);
}

function constrain(rule: ClassificationRule): ClassificationRule {
  if (rule.nationalCode || rule.tariffEdition || rule.direction !== "import" || rule.country === "*")
    throw new Error("UNSUPPORTED_PREVIEW_RULE");
  const copy = structuredClone(rule);
  for (const id of rule.sourceIds) {
    for (const [key, value, question] of additionalConditions[id] ?? []) {
      if (copy.requiredAttributes.includes(key)) throw new Error("PREVIEW_CONDITION_COLLISION");
      copy.requiredAttributes.push(key);
      copy.attributeConditions[key] = [value];
      copy.questions[key] = question;
    }
  }
  return copy;
}

/** An isolated, reference-only HS6 catalog. There is no path from this object to assignment events. */
export class ClassificationPreview {
  readonly #base: ClassificationCatalog;
  readonly #preview: ClassificationCatalog;
  readonly #reviews: Map<string, CandidateReview>;
  readonly #data: Dataset;
  constructor(base: ClassificationCatalog, data: Dataset,
    document: PreviewDocument = JSON.parse(readFileSync(new URL("classification-reviews.json", dataDirectory), "utf8"))) {
    if (!document || document.decision !== "candidate_only" || document.baseDigest !== base.digest ||
        !Array.isArray(document.entries) || !document.entries.length)
      throw new Error("PREVIEW_CATALOG_MISMATCH");
    this.#base = base;
    this.#data = data;
    this.#reviews = new Map();
    for (const row of document.entries) {
      validateReview(row);
      const old = base.source(row.id);
      if (!old || this.#reviews.has(row.id) || row.checkedOn <= old.effectiveThrough)
        throw new Error("INVALID_PREVIEW_SOURCE");
      if (row.pendingOriginalUrl !== undefined && (row.decision !== "verified" ||
          row.pendingOriginalUrl !== old.url || row.evidence.some(e => e.url === old.url) ||
          new Set(row.evidence.map(e => e.url)).size < 2))
        throw new Error("INVALID_ALTERNATIVE_EVIDENCE");
      this.#reviews.set(row.id, structuredClone(row));
    }
    const sources = base.sources.flatMap(source => {
      const row = this.#reviews.get(source.id);
      if (row?.decision !== "verified" || !row.reviewBy) return [];
      return [{ ...source, title: row.evidence[0]!.section.slice(0, 1000), url: row.evidence[0]!.url,
        checkedOn: row.checkedOn, reviewBy: row.reviewBy,
        effectiveFrom: row.checkedOn, effectiveThrough: row.reviewBy, terms: row.findingJa }];
    });
    const included = new Set(sources.map(s => s.id));
    const rules = base.rules.filter(r => r.sourceIds.every(id => included.has(id))).map(constrain);
    this.#preview = new ClassificationCatalog({ version: document.version, sources, rules }, data);
  }

  propose(input: unknown, now = new Date()) {
    const request = parseClassificationRequest(input, this.#data);
    const { context, product } = request;
    const scope = context.direction === "import" && context.hsEdition === "HS2022"
      ? exactAliasScope(product.description, context.country) : undefined;
    const specific = analyzeClassificationCandidates(request, this.#preview, this.#data, now, "description", scope);
    const original = analyzeClassificationCandidates(request, this.#base, this.#data, now, "description", scope);
    // Do not let the index replace a held, expired or contradicted country-specific decision.
    const extra = specific.proposal.status === "unsupported" && original.proposal.status === "unsupported"
      ? productPreview(request, this.#data, now) : undefined;
    const analysis = extra?.analysis ?? specific;
    const { proposal } = analysis;
    const questions = prioritizeQuestions(analysis);
    // The shared proposal has three detail slots. Keep every matching identity
    // visible when more codes survive, including the fourth coffee subdivision.
    const matchedHs6 = [...new Set(analysis.rankedCandidates.map(c => c.rule.hs6))].sort();
    const ids = new Set(analysis.rankedCandidates.flatMap(c => c.rule.sourceIds));
    const evidence = [...ids].sort().map(id => structuredClone((extra?.reviews ?? this.#reviews).get(id)!));
    // Distinguish a potentially matching unreviewed rule from an unknown product.
    const held = original.proposal.findings.filter(f => f.sourceId && !this.#preview.source(f.sourceId));
    const hasGap = proposal.status === "unsupported" && held.length > 0;
    return {
      mode: "candidate_only" as const, reviewedOn: todayJst(now), baseDigest: this.#base.digest,
      proposal: hasGap ? { ...proposal, status: "review_required" as const, findings: held } : proposal,
      matchedHs6, questions, evidence, approvalGranted: false as const, shippingAuthorized: false as const,
      declarationAuthorized: false as const,
    };
  }

  /** A copy of the active candidate windows for the daily expiry forecast. */
  activeWindows(date: string) {
    const sources = this.#preview.sources.filter(s => s.checkedOn <= date && date <= s.reviewBy)
      .map(({ id, reviewBy }) => ({ id, reviewBy }));
    const ends = new Map(sources.map(s => [s.id, s.reviewBy]));
    const rules = this.#preview.rules.flatMap(r => {
      const dates = r.sourceIds.map(id => ends.get(id));
      if (dates.includes(undefined)) return [];
      return [{ country: r.country, through: dates.sort()[0]! }];
    });
    const originalsPending = sources.filter(s => this.#reviews.get(s.id)?.pendingOriginalUrl)
      .map(s => s.id).sort();
    return { sources, rules, originalsPending };
  }

  coverage(now = new Date(), country?: string) {
    const date = todayJst(now);
    if (country !== undefined && ![...this.#data.countries, ...this.#data.supplementalRegions]
      .some(r => r.inScope && r.code === country && !["KP", "AQ"].includes(country)))
      throw new InputError([{ path: "/country", code: "UNKNOWN_REVIEW_DESTINATION" }]);
    const included = (countries: string[]) => !country || countries.includes(country);
    const activeSources = this.#preview.sources.filter(s => included(s.countries) && s.checkedOn <= date && date <= s.reviewBy);
    const rules = this.#base.rules.filter(r => !country || country === r.country);
    const countries = new Set<string>();
    let available = 0;
    const groups = new Map<string, { sourceIds: string[]; ruleCount: number; countries: Set<string> }>();
    for (const rule of rules) {
      const context = { country: rule.country, direction: "import" as const, date, hsEdition: rule.hsEdition };
      const missing = rule.sourceIds.filter(id => {
        const s = this.#preview.source(id);
        return !s || classificationSourceIssue(s, context, date);
      }).sort();
      if (!missing.length) {
        countries.add(rule.country);
        available++;
      } else {
        const key = JSON.stringify(missing);
        const group = groups.get(key) ?? { sourceIds: missing, ruleCount: 0, countries: new Set<string>() };
        group.ruleCount++;
        group.countries.add(rule.country);
        groups.set(key, group);
      }
    }
    const queue = [...groups.values()].map(g => ({
      ...g, countries: [...g.countries].sort(),
      urls: [...new Set(g.sourceIds.map(id => this.#base.source(id)!.url))].sort(),
      // Do not publish upcoming decisions or make an expired verification look current.
      reasons: g.sourceIds.map(id => {
        const r = this.#reviews.get(id);
        if (!r || date < r.checkedOn) return { id, messageJa: "この基準日までに確認した記録がありません。" };
        if (r.decision === "hold") return { id, messageJa: r.findingJa };
        return { id, messageJa: "確認期限（" + r.reviewBy + "）を過ぎました。対象版を再照合してください。" };
      }),
    })).sort((a,b) => b.ruleCount * a.urls.length - a.ruleCount * b.urls.length ||
      b.ruleCount - a.ruleCount || a.sourceIds.join().localeCompare(b.sourceIds.join()));
    const references = [...this.#data.customsFeeReferences ?? [], ...this.#data.importControlReferences ?? []]
      .filter(r => included(r.countries)).map(row => {
        const review = latestReview(this.#data, row, date);
        return { id: row.id, kind: "terms" in row ? "customs_fee" : "import_control",
          active: !!(review?.decision === "verified" && review.reviewBy && date <= review.reviewBy),
          reviewBy: review?.reviewBy ?? null, corrected: !!review?.corrected,
          ...(country && review ? { findingJa: review.findingJa, evidence: structuredClone(review.evidence) } : {}) };
      });
    return {
      mode: "candidate_only" as const, date, country: country ?? null, catalogVersion: this.#preview.version,
      baseDigest: this.#base.digest, availableSources: activeSources.length,
      totalSources: this.#base.sources.filter(s => included(s.countries)).length,
      availableRules: available, heldRules: rules.length - available, countries: [...countries].sort(),
      nextDeadline: [...activeSources.map(s => s.reviewBy), ...references.flatMap(r => r.active ? [r.reviewBy!] : [])].sort()[0] ?? null,
      references, queue, approvalGranted: false as const, shippingAuthorized: false as const,
      declarationAuthorized: false as const,
    };
  }
}
