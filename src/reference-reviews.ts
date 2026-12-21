import { createHash } from "node:crypto";
import type { CustomsFeeReference } from "./customs-fees.ts";
import type { ImportControlReference } from "./import-controls.ts";
import type { Dataset } from "./types.ts";

export type Evidence = { url: string; section: string };
type Base = CustomsFeeReference | ImportControlReference;
type Correction = Partial<Pick<CustomsFeeReference, "labelJa" | "basisJa" | "conditionsJa">> |
  Partial<Pick<ImportControlReference, "titleJa" | "submissionJa" | "conditionJa" | "documents">>;
export interface ReviewEntry {
  id: string;
  decision: "verified" | "hold";
  findingJa: string;
  evidence: Evidence[];
  checkedOn: string;
  reviewBy: string | null;
}
export interface ReferenceReview extends ReviewEntry {
  kind: "customs_fee" | "import_control";
  baseSha256: string;
  corrected?: Correction;
}

export function referenceDigest(row: Base): string {
  return createHash("sha256").update(JSON.stringify(row)).digest("hex");
}

function day(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function validateReview(row: ReviewEntry) {
  if (!row || typeof row.id !== "string" || !row.id || !day(row.checkedOn) ||
      typeof row.findingJa !== "string" || !row.findingJa.trim() ||
      !(row.decision === "hold" ? row.reviewBy === null : row.decision === "verified" &&
        day(row.reviewBy) && row.checkedOn <= row.reviewBy) ||
      !Array.isArray(row.evidence) || !row.evidence.length || row.evidence.some(item => {
        if (!item || typeof item.section !== "string" || !item.section.trim() ||
            typeof item.url !== "string" || !URL.canParse(item.url)) return true;
        const url = new URL(item.url);
        return url.protocol !== "https:" || !!url.username || !!url.password;
      })) throw new Error("INVALID_REVIEW_EVIDENCE");
}

export function loadReferenceReviews(data: Dataset, input: unknown): ReferenceReview[] {
  if (!Array.isArray(input)) throw new Error("INVALID_REFERENCE_REVIEWS");
  const seen = new Set<string>();
  for (const review of input as ReferenceReview[]) {
    validateReview(review);
    const fee = review.kind === "customs_fee";
    const source = (fee ? data.customsFeeReferences : data.importControlReferences)?.find(r => r.id === review.id);
    const key = review.kind + "/" + review.id + "/" + review.checkedOn;
    if ((!fee && review.kind !== "import_control") || !source || referenceDigest(source) !== review.baseSha256 ||
        seen.has(key) || review.checkedOn <= source.referenceThrough)
      throw new Error("REFERENCE_REVIEW_MISMATCH:" + review.id);
    seen.add(key);
    // No corrections to amount, rate, currency, applicability filters or authority.
    const allowed = fee ? ["labelJa", "basisJa", "conditionsJa"] : ["titleJa", "submissionJa", "conditionJa", "documents"];
    if (review.corrected !== undefined && (review.decision !== "verified" || !review.corrected ||
        typeof review.corrected !== "object" || Array.isArray(review.corrected) ||
        Object.keys(review.corrected).some(k => !allowed.includes(k))))
      throw new Error("INVALID_REFERENCE_CORRECTION:" + review.id);
  }
  return input;
}

/** A new decision replaces its predecessor from that day only, even when it is a hold. */
export function latestReview(data: Dataset, row: Base, asOf: string): ReferenceReview | undefined {
  let latest: ReferenceReview | undefined;
  const kind = "terms" in row ? "customs_fee" : "import_control";
  for (const review of data.referenceReviews ?? []) {
    if (review.kind === kind && review.id === row.id && review.checkedOn <= asOf &&
        (!latest || review.checkedOn > latest.checkedOn)) latest = review;
  }
  return latest && latest.baseSha256 === referenceDigest(row) ? latest : undefined;
}

/** Materialize only the reviewed interval. Never bridge a gap or expose a future decision. */
export function reviewedReference<T extends Base>(data: Dataset, row: T, date: string, asOf: string): T | null {
  if (row.referenceFrom <= date && date <= row.referenceThrough) return structuredClone(row);
  const review = latestReview(data, row, asOf);
  if (!review || review.decision !== "verified" || !review.reviewBy ||
      date < review.checkedOn || date > review.reviewBy || asOf > review.reviewBy) return null;
  return structuredClone({
    ...row, ...review.corrected, referenceFrom: review.checkedOn, referenceThrough: review.reviewBy,
    sources: review.evidence.map(({ url, section }) => ({
      url, title: section, authority: row.sources.find(s => s.url === url)?.authority ?? new URL(url).hostname,
    })),
  });
}
