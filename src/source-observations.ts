import { createHash } from "node:crypto";
import { discoveryCountries, acquisitionCountries, isReferenceDocument } from "./tariff-source-registry.ts";

export interface ObservedAsset {
  kind: string;
  url: string;
  sha256: string;
}
export interface AcquisitionResult {
  country: string;
  status: string;
  edition: string | null;
  assets: readonly ObservedAsset[];
  failures: readonly { url: string; reason: string }[];
}
export interface Observation {
  attemptedAt: string;
  result: "baseline" | "changed" | "unchanged" | "incomplete" | "manual";
  observedAt: string | null;
  changedAt: string | null;
  edition: string | null;
  fingerprint: string | null;
  documents: ObservedAsset[];
  /** Documents from the latest incomplete attempt, never used in the approved fingerprint. */
  partialDocuments?: ObservedAsset[];
  failures: { url: string; reason: string }[];
}
export interface ObservationLedger {
  version: 1;
  countries: Record<string, Observation>;
}
export const emptyLedger = (): ObservationLedger => ({ version: 1, countries: {} });
const epochSlot = 6 * 3_600_000;
const dailySlots = 4;
const major = new Set<string>(discoveryCountries);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const timeOk = (s: unknown): s is string =>
  typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;

// A delayed scheduled run can skip an entire UTC slot. Recover up to one
// missed slot in addition to the regular rotation and short-term retries.
export function watchCountries(now: Date, previous: ObservationLedger = emptyLedger()): string[] {
  const slot = Math.floor(now.getTime() / epochSlot) % dailySlots;
  const rotating = acquisitionCountries.filter((c) => c !== "KP" && !major.has(c));
  const due = new Set([...major, ...rotating.filter((_, i) => i % dailySlots === slot)]);
  const oldestFirst = rotating
    .filter(c => !due.has(c) && previous.countries[c])
    .sort((a, b) => previous.countries[a]!.attemptedAt.localeCompare(previous.countries[b]!.attemptedAt) ||
      a.localeCompare(b));
  const missed: string[] = [], retries: string[] = [];
  for (const country of oldestFirst) {
    const row = previous.countries[country]!;
    const age = now.getTime() - Date.parse(row.attemptedAt);
    if (age >= dailySlots * epochSlot) missed.push(country);
    else if (age >= epochSlot / 2 && row.result === "incomplete" && row.failures.length &&
      row.failures.every(({ reason }) => /^SOURCE_(TIMEOUT|TRANSPORT_FAILED|BODY_READ_FAILED|(?:RANGE_)?(?:LENGTH_MISMATCH|HTTP_5[0-9]{2}))$/.test(reason)))
      retries.push(country);
  }
  return [...due, ...missed.slice(0, Math.ceil(rotating.length / dailySlots)), ...retries.slice(0, 3)];
}

function documentList(assets: readonly ObservedAsset[]): ObservedAsset[] {
  const documents = new Map<string, ObservedAsset>();
  for (const { kind, url, sha256 } of assets) {
    if (kind === "index") continue; // Navigation, counters and page chrome are not a tariff release.
    if (!/^[0-9a-f]{64}$/.test(sha256) || !URL.canParse(url) || new URL(url).protocol !== "https:")
      throw new Error("INVALID_OBSERVATION_ASSET");
    const key = JSON.stringify([kind, url]);
    if (documents.has(key) && documents.get(key)!.sha256 !== sha256)
      throw new Error("CONFLICTING_OBSERVATION_ASSET");
    documents.set(key, { kind, url, sha256 });
  }
  return Array.from(documents.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, v]) => v);
}
export function observationFingerprint(edition: string | null, documents: readonly ObservedAsset[]): string {
  return digest(JSON.stringify([edition, documentList(documents).map((d) => [d.kind, d.url, d.sha256])]));
}

export function parseObservationLedger(input: unknown): ObservationLedger {
  const data = input as ObservationLedger | null;
  if (
    !data ||
    data.version !== 1 ||
    !data.countries ||
    typeof data.countries !== "object" ||
    Array.isArray(data.countries)
  )
    throw new Error("INVALID_OBSERVATION_LEDGER");
  for (const [country, row] of Object.entries(data.countries)) {
    if (
      !/^[A-Z]{2}$/.test(country) ||
      !row ||
      !timeOk(row.attemptedAt) ||
      !Array.isArray(row.documents) ||
      !Array.isArray(row.failures) ||
      !["baseline", "changed", "unchanged", "incomplete", "manual"].includes(row.result) ||
      !(row.edition === null || typeof row.edition === "string")
    )
      throw new Error("INVALID_OBSERVATION_ROW");
    if (row.fingerprint === null) {
      if (
        row.documents.length ||
        row.observedAt !== null ||
        row.changedAt !== null ||
        !["incomplete", "manual"].includes(row.result)
      )
        throw new Error("INVALID_EMPTY_OBSERVATION");
    } else if (
      !row.documents.length ||
      !timeOk(row.observedAt) ||
      !timeOk(row.changedAt) ||
      row.changedAt > row.observedAt ||
      row.observedAt > row.attemptedAt ||
      row.fingerprint !== observationFingerprint(row.edition, row.documents)
    )
      throw new Error("INVALID_OBSERVATION_DIGEST");
    if (row.partialDocuments !== undefined) {
      if (row.result !== "incomplete" || !Array.isArray(row.partialDocuments)) throw new Error("INVALID_PARTIAL_OBSERVATION");
      documentList(row.partialDocuments);
    }
  }
  return data;
}

/** Seed a running monitor with verified history while retaining a later failed attempt and its hold. */
export function mergeObservationLedgers(seed: ObservationLedger, saved: ObservationLedger): ObservationLedger {
  const result = structuredClone(parseObservationLedger(seed));
  for (const [country, other] of Object.entries(parseObservationLedger(saved).countries)) {
    const prior = result.countries[country];
    if (!prior) {
      result.countries[country] = structuredClone(other);
      continue;
    }
    const latest = other.attemptedAt >= prior.attemptedAt ? other : prior;
    const best = (other.observedAt ?? "") >= (prior.observedAt ?? "") ? other : prior;
    result.countries[country] = structuredClone(latest);
    if ((latest.result === "incomplete" || latest.result === "manual") && best.observedAt &&
        (!latest.observedAt || best.observedAt > latest.observedAt)) {
      Object.assign(result.countries[country]!, { observedAt: best.observedAt, changedAt: best.changedAt,
        fingerprint: best.fingerprint, edition: best.edition, documents: structuredClone(best.documents) });
    }
  }
  return parseObservationLedger(result);
}

export function applyObservations(
  previous: ObservationLedger,
  report: { startedAt: string; results: readonly AcquisitionResult[]; selectedSourceIds?: readonly string[] },
): ObservationLedger {
  if (report.selectedSourceIds !== undefined) throw new Error("FULL_COUNTRY_RECEIPT_REQUIRED");
  const next = structuredClone(parseObservationLedger(previous));
  const when = report.startedAt;
  if (!timeOk(when)) throw new Error("INVALID_OBSERVATION_TIME");
  for (const item of report.results) {
    if (!/^[A-Z]{2}$/.test(item.country) || item.country === "KP")
      throw new Error("INVALID_OBSERVATION_COUNTRY");
    const prior = next.countries[item.country];
    if (prior && prior.attemptedAt >= when) continue;
    const files = documentList(item.assets);
    if (item.status !== "acquired_for_review" || item.failures.length || !files.length) {
      next.countries[item.country] = {
        result: ["reference_only", "no_source_configured"].includes(item.status) ? "manual" : "incomplete",
        attemptedAt: when,
        observedAt: prior?.observedAt ?? null,
        changedAt: prior?.changedAt ?? null,
        edition: prior?.edition ?? null,
        fingerprint: prior?.fingerprint ?? null,
        documents: prior?.documents ?? [],
        ...(item.status === "incomplete" && files.length ? { partialDocuments: files } : {}),
        failures: item.failures.map(({ url, reason }) => ({ url, reason })),
      };
      continue;
    }
    const fingerprint = observationFingerprint(item.edition, files);
    const changed = fingerprint !== prior?.fingerprint;
    next.countries[item.country] = {
      attemptedAt: when,
      observedAt: when,
      changedAt: changed ? when : prior!.changedAt,
      edition: item.edition,
      fingerprint,
      documents: files,
      failures: [],
      result: !prior?.fingerprint ? "baseline" : changed ? "changed" : "unchanged",
    };
  }
  return next;
}

/** Used by the workbench. Successful acquisition alone never approves an order's source version. */
export function sourceReadiness(
  ledger: ObservationLedger,
  country: string,
  reviewedHash: string | undefined,
  now: Date,
) {
  const row = ledger.countries[country];
  const maxAge = major.has(country) ? 2 * epochSlot : 6 * epochSlot;
  const cutoff = row?.observedAt ? Date.parse(row.observedAt) + maxAge : null;
  let status: "unobserved" | "manual" | "failed" | "stale" | "limited_coverage" | "reference_only" | "review_required" | "current";
  if (!row) status = "unobserved";
  else if (row.result === "manual") status = "manual";
  else if (row.result === "incomplete") status = "failed";
  else if (
    cutoff === null ||
    !row.observedAt ||
    Date.parse(row.observedAt) > now.getTime() ||
    now.getTime() >= cutoff
  )
    status = "stale";
  else if (row.documents.every((d) => isReferenceDocument(d.kind))) status = "reference_only";
  else if (row.documents.every((d) => isReferenceDocument(d.kind) || ["partial_schedule", "policy_notice", "policy_attachment"].includes(d.kind)))
    status = "limited_coverage";
  else if (!reviewedHash || row.fingerprint !== reviewedHash) status = "review_required";
  else status = "current";
  return {
    country,
    status,
    observedAt: row?.observedAt ?? null,
    attemptedAt: row?.attemptedAt ?? null,
    changedAt: row?.changedAt ?? null,
    observationResult: row?.result ?? null,
    failureReasons: [...new Set(row?.failures.map((f) => f.reason) ?? [])],
    edition: row?.edition ?? null,
    fingerprint: row?.fingerprint ?? null,
    documentCount: row?.documents.length ?? 0,
    partialDocumentCount: row?.partialDocuments?.length ?? 0,
    partialSourceUrls: row?.partialDocuments?.slice(0, 3).map(d => d.url) ?? [],
    sourceUrls:
      row?.documents
        .filter((d) => d.kind !== "chapter")
        .slice(0, 3)
        .map((d) => d.url) ?? [],
    expiresAt: cutoff === null ? null : new Date(cutoff).toISOString(),
  };
}
