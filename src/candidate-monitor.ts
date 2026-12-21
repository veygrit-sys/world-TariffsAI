import type { ClassificationPreview } from "./classification-preview.ts";
import type { DataReviewReport } from "./data-review.ts";

// This module also runs in the issue writer, where no npm packages are installed.
interface Counts {
  sources: number;
  rules: number;
  destinations: number;
  references: number;
}
interface Window { checkedOn: string; reviewBy: string }
export interface CandidateMonitor {
  version: string;
  totalSources: number;
  totalRules: number;
  totalReferences: number;
  current: Counts;
  // Active rows only. Project expirations without leaking future review decisions.
  deadlines: { through: string; after: Counts }[];
  productQuestions: Window;
  blockedSources: string[];
  originalsPending: string[];
}

export function candidateMonitor(preview: ClassificationPreview, date: string, productQuestions: Window): CandidateMonitor {
  const today = preview.coverage(new Date(date + "T00:00:00+09:00"));
  const { sources, rules, originalsPending } = preview.activeWindows(date);
  const references = today.references.filter(r => r.active);
  const count = (after: string): Counts => {
    const retained = rules.filter(r => r.through > after);
    return { sources: sources.filter(s => s.reviewBy > after).length, rules: retained.length,
      destinations: new Set(retained.map(r => r.country)).size,
      references: references.filter(r => r.reviewBy! > after).length };
  };
  const current = count("");
  if (current.sources !== today.availableSources || current.rules !== today.availableRules ||
      current.destinations !== today.countries.length) throw new Error("INCONSISTENT_PREVIEW_COVERAGE");
  const dates = new Set([...sources.map(s => s.reviewBy), ...references.map(r => r.reviewBy!)]);
  return {
    version: today.catalogVersion, totalSources: today.totalSources,
    totalRules: today.availableRules + today.heldRules, totalReferences: today.references.length,
    current, productQuestions, originalsPending,
    deadlines: [...dates].sort().map(through => ({ through, after: count(through) })),
    blockedSources: [...new Set(today.queue.flatMap(group => group.sourceIds))].sort(),
  };
}

export function validateCandidateMonitor(m: CandidateMonitor | undefined, report: DataReviewReport, validDate: (d: unknown) => boolean) {
  const number = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000;
  const invalid = (): never => { throw new Error("INVALID_DATA_REVIEW_REPORT_CANDIDATES"); };
  if (!m || typeof m.version !== "string" || !/^[\w.:-]{1,100}$/.test(m.version) ||
      ![m.totalSources, m.totalRules, m.totalReferences].every(number) ||
      [m.blockedSources, m.originalsPending].some(ids => !Array.isArray(ids) ||
        ids.length > m.totalSources || ids.some(id => typeof id !== "string" || !/^[\w.:-]{1,150}$/.test(id))) ||
      new Set([...m.blockedSources, ...m.originalsPending]).size !== m.blockedSources.length + m.originalsPending.length ||
      !Array.isArray(m.deadlines) || m.deadlines.length > m.totalSources + m.totalReferences ||
      !validDate(m.productQuestions?.checkedOn) || !validDate(m.productQuestions?.reviewBy) ||
      m.productQuestions.checkedOn > m.productQuestions.reviewBy) return invalid();
  const check = (c: Counts, max: Counts) => {
    if (!c || ![c.sources,c.rules,c.destinations,c.references].every(number) ||
        c.sources > max.sources || c.rules > max.rules || c.references > max.references ||
        c.destinations > max.destinations || c.destinations > c.rules ||
        (c.rules > 0 && (!c.sources || !c.destinations))) invalid();
  };
  check(m.current, { sources: m.totalSources - m.blockedSources.length, rules: m.totalRules,
    references: m.totalReferences, destinations: 250 });
  if (m.originalsPending.length > m.current.sources) invalid();
  let before = m.current, previous = "";
  for (const row of m.deadlines) {
    if (!validDate(row?.through) || row.through < report.date || row.through <= previous) invalid();
    check(row.after, before);
    if (row.after.sources === before.sources && row.after.references === before.references) invalid();
    before = row.after;
    previous = row.through;
  }
  if (before.sources || before.rules || before.references) invalid();
}

export function candidateStatus(m: CandidateMonitor, report: DataReviewReport) {
  const q = m.productQuestions;
  if (m.originalsPending.length || m.current.rules < m.totalRules || m.current.sources < m.totalSources ||
      m.current.references < m.totalReferences || report.date < q.checkedOn ||
      report.date >= q.reviewBy || m.deadlines[0]?.through === report.date) return "due";
  return q.reviewBy <= report.warnThrough || m.deadlines.some(r => r.through <= report.warnThrough)
    ? "upcoming" : "clear";
}

export function candidateSummary(report: DataReviewReport): string {
  const m = report.candidateCoverage;
  if (!m) return "";
  const q = m.productQuestions;
  const state = report.date < q.checkedOn ? "not yet checked" : report.date > q.reviewBy ? "expired" :
    report.date === q.reviewBy ? "due today" : q.reviewBy <= report.warnThrough ? "upcoming" : "active";
  const line = (label: string, c: Counts) =>
    `| ${label} | ${c.sources} | ${c.rules} | ${c.destinations} | ${c.references} |`;
  return [
    "### HS6 reference candidates (independent of the default catalog and approvals)", "",
    `Version \`${m.version}\`. Held rules: ${m.totalRules - m.current.rules} / ${m.totalRules}.`,
    `JP/US/GB product questions: ${state}, through ${q.reviewBy} JST. Fixed-edition search is independent.`, "",
    "Availability if no further reviews are recorded", "",
    "| Period | Sources | Rules | Destinations | Fees and controls |",
    "| --- | ---: | ---: | ---: | ---: |",
    line("Today", m.current),
    ...m.deadlines.slice(0, 10).map(r => line("After " + r.through +
      (r.through === report.date ? " (due today)" : r.through <= report.warnThrough ? " (upcoming)" : ""), r.after)), "",
    ...(m.originalsPending.length ? ["Alternative evidence only, original retrieval pending (first 10): " +
      m.originalsPending.slice(0,10).join(", "), ""] : []),
    ...(m.blockedSources.length ? ["Blocked source IDs (first 10): " + m.blockedSources.slice(0,10).join(", "), ""] : []),
  ].join("\n");
}
