import { createHash } from "node:crypto";
import { discoveryCountries, acquisitionCountries } from "./tariff-source-registry.ts";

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
  failures: { url: string; reason: string }[];
}
export interface ObservationLedger {
  version: 1;
  countries: Record<string, Observation>;
}
export const emptyLedger = (): ObservationLedger => ({ version: 1, countries: {} });
const epochSlot = 6 * 3_600_000;
const major = new Set<string>(discoveryCountries);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const timeOk = (s: unknown): s is string =>
  typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;

// The weekly rotation continues even when a publisher repeatedly fails. Retry the oldest outstanding records first.
export function watchCountries(now: Date, previous: ObservationLedger = emptyLedger()): string[] {
  const slot = Math.floor(now.getTime() / epochSlot) % 28;
  const rotating = acquisitionCountries.filter((c) => c !== "KP" && !major.has(c));
  const due = new Set([...major, ...rotating.filter((_, i) => i % 28 === slot)]);
  const retries = rotating
    .filter((country) => {
      const row = previous.countries[country];
      if (!row || due.has(country) || now.getTime() - Date.parse(row.attemptedAt) < epochSlot / 2) return false;
      return (
        row.result === "incomplete" ||
        (row.observedAt !== null && now.getTime() - Date.parse(row.observedAt) >= 7 * 24 * 3_600_000)
      );
    })
    .sort(
      (a, b) =>
        previous.countries[a]!.attemptedAt.localeCompare(previous.countries[b]!.attemptedAt) ||
        a.localeCompare(b),
    );
  return [...due, ...retries.slice(0, 3)];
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
  }
  return data;
}

export function applyObservations(
  previous: ObservationLedger,
  report: { startedAt: string; results: readonly AcquisitionResult[] },
): ObservationLedger {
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
  const maxAge = major.has(country) ? 2 * epochSlot : 8 * 24 * 3_600_000;
  const cutoff = row?.observedAt ? Date.parse(row.observedAt) + maxAge : null;
  let status: "unobserved" | "manual" | "failed" | "stale" | "review_required" | "current";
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
    sourceUrls:
      row?.documents
        .filter((d) => ["edition", "base_schedule", "policy_attachment", "policy_notice"].includes(d.kind))
        .slice(0, 3)
        .map((d) => d.url) ?? [],
    expiresAt: cutoff === null ? null : new Date(cutoff).toISOString(),
  };
}
