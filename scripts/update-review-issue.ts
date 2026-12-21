import { candidateStatus, candidateSummary, validateCandidateMonitor } from "../src/candidate-monitor.ts";
const candidateMarker = "<!-- veygrit:candidate-coverage:v4 -->";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { DataReviewReport } from "../src/data-review.ts";

export const reviewIssueMarker = "<!-- veygrit:data-review-monitor:v1 -->";
const referenceMonitorMarker = "<!-- veygrit:reference-coverage:v3 -->";
const legacyArrayFields = [
  "primarySourcesDue", "primarySourcesDueToday", "primarySourcesExpired", "primarySourcesUpcoming",
  "activeRulesDue", "activeRulesDueToday", "activeRulesExpired", "activeRulesUpcoming",
  "unobservedSources", "unobservedActiveRules",
] as const;
const classificationArrayFields = [
  "classificationSourcesDue", "classificationSourcesDueToday", "classificationSourcesExpired",
  "classificationSourcesUpcoming", "unobservedClassificationSources",
] as const;
const arrayFields = [...legacyArrayFields, ...classificationArrayFields];

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Issue = { number: number; body: string | null; state: string; pull_request?: unknown; user?: { login: string } };
const validDate = (date: unknown): date is string => typeof date === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) &&
  new Date(date).toISOString().slice(0, 10) === date;

/** Reject missing, truncated, and contradictory reports before touching any issue. */
export function parseNotificationReport(value: unknown): DataReviewReport {
  if (value === null || typeof value !== "object") throw new Error("INVALID_DATA_REVIEW_REPORT");
  const supplied = value as Record<string, unknown>;
  let report = value as DataReviewReport;
  if (report.reportVersion !== 4 && "candidateCoverage" in supplied)
    throw new Error("INVALID_DATA_REVIEW_REPORT");
  if ((report.reportVersion === 1 || report.reportVersion === 2) && "referenceCoverage" in supplied)
    throw new Error("INVALID_DATA_REVIEW_REPORT");
  if (report.reportVersion === 1) {
    // A legacy producer cannot silently drop or downgrade classification warnings.
    if (classificationArrayFields.some(key => key in supplied) || "classificationScope" in supplied)
      throw new Error("INVALID_DATA_REVIEW_REPORT");
    report = { ...report, reportVersion: 2, classificationScope: "not_supplied",
      classificationSourcesDue: [], classificationSourcesDueToday: [], classificationSourcesExpired: [],
      classificationSourcesUpcoming: [], unobservedClassificationSources: [] };
  }
  if ((report.reportVersion !== 2 && report.reportVersion !== 3 && report.reportVersion !== 4) || report.scope !== "bundled_primary_sources_and_current_rules" ||
      !["loaded_classification_catalog_sources", "not_supplied"].includes(report.classificationScope) ||
      !validDate(report.date) || !validDate(report.warnThrough) ||
      typeof report.ruleSetVersion !== "string" || !/^[A-Za-z0-9_.:-]{1,100}$/.test(report.ruleSetVersion) ||
      !Number.isInteger(report.warningDays) || report.warningDays < 0 || report.warningDays > 90 ||
      arrayFields.some((key) => !Array.isArray(report[key]) || report[key].length > 10_000 ||
        report[key].some((entry) => entry === null || typeof entry !== "object" ||
          typeof entry.id !== "string" || !/^[A-Za-z0-9_.:-]{1,150}$/.test(entry.id))))
    throw new Error("INVALID_DATA_REVIEW_REPORT");
  const expectedWarnThrough = new Date(Date.parse(report.date + "T00:00:00Z") + report.warningDays * 86_400_000)
    .toISOString().slice(0, 10);
  if (report.warnThrough !== expectedWarnThrough ||
      (report.classificationScope === "not_supplied" && classificationArrayFields.some(key => report[key].length)))
    throw new Error("INCONSISTENT_DATA_REVIEW_REPORT");
  for (const key of arrayFields) {
    const ids = new Set<string>();
    const dateKey = key.startsWith("unobserved") ? "checkedOn" : "reviewBy";
    for (const entry of report[key]) {
      const row = entry as unknown as Record<string, unknown>;
      if (ids.has(entry.id) || !validDate(row[dateKey])) throw new Error("INVALID_DATA_REVIEW_REPORT");
      ids.add(entry.id);
      if (key.startsWith("classificationSources") && (!validDate(row.effectiveThrough) || !validDate(row.dueOn) ||
          row.dueOn !== (String(row.reviewBy) < row.effectiveThrough ? row.reviewBy : row.effectiveThrough)))
        throw new Error("INVALID_DATA_REVIEW_REPORT");
      if (key.startsWith("unobserved") && String(row.checkedOn) <= report.date)
        throw new Error("INCONSISTENT_DATA_REVIEW_REPORT");
    }
  }
  const checkPartitions = (due: { id: string }[], today: { id: string }[], expired: { id: string }[], upcoming: { id: string }[], deadline: (row: { id: string }) => string) => {
    if (due.some(row => deadline(row) > report.date) || today.some(row => deadline(row) !== report.date) ||
        expired.some(row => deadline(row) >= report.date) || upcoming.some(row => deadline(row) <= report.date || deadline(row) > report.warnThrough))
      throw new Error("INCONSISTENT_DATA_REVIEW_REPORT");
    const dueById = new Map(due.map(row => [row.id, row]));
    if (due.length !== today.length + expired.length || upcoming.some(row => dueById.has(row.id)) ||
        [...today, ...expired].some(row => !isDeepStrictEqual(row, dueById.get(row.id))))
      throw new Error("INCONSISTENT_DATA_REVIEW_REPORT");
  };
  const reviewDate = (row: { id: string }) => (row as { id: string; reviewBy: string }).reviewBy;
  checkPartitions(report.primarySourcesDue, report.primarySourcesDueToday, report.primarySourcesExpired, report.primarySourcesUpcoming, reviewDate);
  checkPartitions(report.activeRulesDue, report.activeRulesDueToday, report.activeRulesExpired, report.activeRulesUpcoming, reviewDate);
  checkPartitions(report.classificationSourcesDue, report.classificationSourcesDueToday, report.classificationSourcesExpired, report.classificationSourcesUpcoming,
    row => (row as { id: string; dueOn: string }).dueOn);
  const coverage = report.referenceCoverage;
  if (report.reportVersion === 3 || report.reportVersion === 4) {
    if (!coverage || (coverage.country !== null && (typeof coverage.country !== "string" || !/^[A-Z]{2}$/.test(coverage.country))) ||
        !coverage.tracked || [coverage.tracked.customs_fee, coverage.tracked.import_control].some(n => !Number.isSafeInteger(n) || n < 0) ||
        !Array.isArray(coverage.warnings) || coverage.warnings.length > 10_000)
      throw new Error("INVALID_DATA_REVIEW_REPORT");
    const ids = new Set<string>();
    const counts = { customs_fee: 0, import_control: 0 };
    for (const row of coverage.warnings) {
      if (!row || !["customs_fee", "import_control"].includes(row.kind) ||
          typeof row.id !== "string" || !/^[a-z][a-z0-9_]{2,79}$/.test(row.id) ||
          !Array.isArray(row.countries) || !row.countries.length || row.countries.length > 250 ||
          row.countries.some(c => typeof c !== "string" || !/^[A-Z]{2}$/.test(c)) ||
          new Set(row.countries).size !== row.countries.length || !validDate(row.referenceThrough) ||
          ids.has(row.kind + ":" + row.id))
        throw new Error("INVALID_DATA_REVIEW_REPORT");
      ids.add(row.kind + ":" + row.id);
      counts[row.kind]++;
      if (counts[row.kind] > coverage.tracked[row.kind]) throw new Error("INCONSISTENT_DATA_REVIEW_REPORT");
      const status = row.referenceThrough < report.date ? "expired" : row.referenceThrough === report.date ? "ends_today" : "upcoming";
      if (row.status !== status || row.referenceThrough > report.warnThrough ||
          (coverage.country !== null && !row.countries.includes(coverage.country)))
        throw new Error("INCONSISTENT_DATA_REVIEW_REPORT");
    }
  }
  const warnings = coverage?.warnings ?? [];
  const due = warnings.filter(row => row.status !== "upcoming").length + report.primarySourcesDue.length + report.activeRulesDue.length + report.classificationSourcesDue.length +
    report.unobservedSources.length + report.unobservedActiveRules.length + report.unobservedClassificationSources.length;
  const upcoming = warnings.filter(row => row.status === "upcoming").length + report.primarySourcesUpcoming.length + report.activeRulesUpcoming.length + report.classificationSourcesUpcoming.length;
  if (report.reportVersion === 4) {
    if (report.classificationScope !== "loaded_classification_catalog_sources")
      throw new Error("INVALID_DATA_REVIEW_REPORT");
    validateCandidateMonitor(report.candidateCoverage, report, validDate);
  }
  const candidates = report.candidateCoverage && candidateStatus(report.candidateCoverage, report);
  const expected = due || candidates === "due" ? "due" : upcoming || candidates === "upcoming" ? "upcoming" : "clear";
  if (report.status !== expected) throw new Error("INCONSISTENT_DATA_REVIEW_REPORT");
  return report;
}

function fingerprint(report: DataReviewReport): string {
  // Ignore the date and ordering. A deadline moving from today to expired still
  // changes the alert even when another warning keeps the status at "due".
  const ordered = <T extends { id: string }>(rows: T[]) => rows.toSorted((a, b) => a.id.localeCompare(b.id));
  const ids = (rows: { id: string }[]) => ordered(rows).map(row => row.id);
  const today = [report.primarySourcesDueToday, report.activeRulesDueToday, report.classificationSourcesDueToday];
  const references = report.referenceCoverage?.warnings
    .map(row => ({ ...row, countries: row.countries.toSorted() }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  return createHash("sha256").update(JSON.stringify({ status: report.status,
    sources: [...ordered(report.primarySourcesDue), ...ordered(report.primarySourcesUpcoming)],
    rules: [...ordered(report.activeRulesDue), ...ordered(report.activeRulesUpcoming)],
    classificationSources: [...ordered(report.classificationSourcesDue), ...ordered(report.classificationSourcesUpcoming)],
    classificationScope: report.classificationScope,
    candidates: report.candidateCoverage && candidateSummary(report),
    dueSources: ids(report.primarySourcesDue), dueRules: ids(report.activeRulesDue),
    dueClassification: ids(report.classificationSourcesDue), references,
    unobservedClassificationSources: ordered(report.unobservedClassificationSources),
    unobservedSources: ordered(report.unobservedSources), unobservedRules: ordered(report.unobservedActiveRules),
    // Preserve existing fingerprints for reports with no deadlines today.
    dueToday: today.some(rows => rows.length) ? today.map(ids) : undefined,
  })).digest("hex");
}

function deadlineTable(report: DataReviewReport): string {
  const lines = [
    "| Record | Expired | Due today | Upcoming | Future confirmation |",
    "| --- | ---: | ---: | ---: | ---: |",
    `| Primary sources | ${report.primarySourcesExpired.length} | ${report.primarySourcesDueToday.length} | ${report.primarySourcesUpcoming.length} | ${report.unobservedSources.length} |`,
    `| Current rules | ${report.activeRulesExpired.length} | ${report.activeRulesDueToday.length} | ${report.activeRulesUpcoming.length} | ${report.unobservedActiveRules.length} |`,
  ];
  if (report.classificationScope === "loaded_classification_catalog_sources")
    lines.push(`| Classification sources | ${report.classificationSourcesExpired.length} | ${report.classificationSourcesDueToday.length} | ${report.classificationSourcesUpcoming.length} | ${report.unobservedClassificationSources.length} |`);
  if (report.referenceCoverage) {
    for (const kind of ["customs_fee", "import_control"] as const) {
      const rows = report.referenceCoverage.warnings.filter(row => row.kind === kind);
      const counts = ["expired", "ends_today", "upcoming"].map(status => rows.filter(row => row.status === status).length);
      lines.push(`| ${kind === "customs_fee" ? "Customs fees" : "Import controls"} | ${counts.join(" | ")} | — |`);
    }
  }
  if (report.candidateCoverage) lines.push("", candidateSummary(report));
  return lines.join("\n");
}

export function issueBody(report: DataReviewReport, runUrl: string): string {
  const lines = [reviewIssueMarker, `<!-- review-fingerprint:${fingerprint(report)} -->`,
    ...(report.referenceCoverage ? [referenceMonitorMarker] : []),
    ...(report.candidateCoverage ? [candidateMarker] : []),
    "# Customs data review", "", `Checked: ${report.date} (JST). Status: **${report.status}**.`, "",
    `Warning window: ${report.warningDays} days. Dataset: \`${report.ruleSetVersion.replaceAll("`", "")}\`.`, "",
    deadlineTable(report), ""];
  const group = (title: string, entries: { id: string; reviewBy?: string; checkedOn?: string; dueOn?: string; effectiveThrough?: string }[]) => {
    if (!entries.length) return;
    lines.push(`## ${title} (${entries.length})`, "");
    for (const entry of entries.slice(0, 20))
      lines.push(`- \`${entry.id}\`: ${entry.dueOn ? "due " + entry.dueOn + " (review " + entry.reviewBy + "; catalog end " + entry.effectiveThrough + ")" : entry.reviewBy ? "review by " + entry.reviewBy : "future confirmation " + entry.checkedOn}`);
    if (entries.length > 20) lines.push(`- ${entries.length - 20} more; see the workflow report artifact.`);
    lines.push("");
  };
  group("Expired primary sources", report.primarySourcesExpired);
  group("Primary sources due today", report.primarySourcesDueToday);
  group("Upcoming primary sources", report.primarySourcesUpcoming);
  group("Expired current rules", report.activeRulesExpired);
  group("Current rules due today", report.activeRulesDueToday);
  group("Upcoming current rules", report.activeRulesUpcoming);
  group("Future source confirmations", report.unobservedSources);
  group("Future rule confirmations", report.unobservedActiveRules);
  group("Expired classification sources", report.classificationSourcesExpired);
  group("Classification sources due today", report.classificationSourcesDueToday);
  group("Upcoming classification sources", report.classificationSourcesUpcoming);
  group("Future classification confirmations", report.unobservedClassificationSources);
  if (report.referenceCoverage) {
    const priority = (countries: string[]) => countries.includes("JP") ? 0 :
      countries.some(c => c === "US" || c === "CN") ? 1 : 2;
    for (const kind of ["customs_fee", "import_control"] as const) {
      const rows = report.referenceCoverage.warnings.filter(row => row.kind === kind)
        .sort((a, b) => priority(a.countries) - priority(b.countries) ||
          a.referenceThrough.localeCompare(b.referenceThrough) || a.id.localeCompare(b.id));
      if (!rows.length) continue;
      const title = kind === "customs_fee" ? "Customs fee" : "Import control";
      lines.push(`## ${title} reference windows (${rows.length})`, "");
      for (const row of rows.slice(0, 12)) {
        lines.push(`- \`${row.id}\` (${row.countries.join(", ")}): ${row.status.replace("_", " ")}; coverage through ${row.referenceThrough} inclusive.`);
      }
      if (rows.length > 12) lines.push(`- ${rows.length - 12} more in the JSON report.`);
      lines.push("");
    }
    lines.push("Reference dates describe the bundled data coverage. Recheck the official sources to confirm the law in force.", "");
  }
  lines.push("Review the primary evidence and submit a reviewed data update. This check never extends deadlines or approves data.", "",
    `Scope: repository primary sources and currently effective rules; classification sources: ${report.classificationScope}. Private approval events, tariff packs and newly published legal changes are not monitored by this workflow.`, "",
    `[Workflow run and JSON report](${runUrl})`, "");
  return lines.join("\n");
}

/** REST-only notifier. Call after report generation succeeds; API failures never clear a warning. */
export async function updateReviewIssue(
  value: unknown,
  options: { repository: string; token: string; runUrl: string; fetch?: Fetch },
): Promise<{ action: "created" | "updated" | "reopened" | "closed" | "clear"; issueNumber?: number }> {
  const report = parseNotificationReport(value);
  if (report.referenceCoverage?.country)
    throw new Error("COUNTRY_FILTERED_REPORT_CANNOT_UPDATE_GLOBAL_ISSUE");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repository) || !options.token ||
      !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+$/.test(options.runUrl))
    throw new Error("INVALID_REVIEW_NOTIFICATION_CONTEXT");
  const request = async (path: string, method = "GET", body?: unknown) => {
    const response = await (options.fetch ?? fetch)(`https://api.github.com/repos/${options.repository}${path}`, {
      method, headers: { accept: "application/vnd.github+json", authorization: `Bearer ${options.token}`,
        "X-GitHub-Api-Version": "2022-11-28", "content-type": "application/json" },
      signal: AbortSignal.timeout(20_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`DATA_REVIEW_GITHUB_API_FAILED_${response.status}`);
    return await response.json() as unknown;
  };
  const existing: Issue[] = [];
  for (let page = 1; ; page++) {
    if (page > 100) throw new Error("DATA_REVIEW_ISSUE_SEARCH_LIMIT");
    const list = await request(`/issues?state=all&per_page=100&page=${page}`) as Issue[];
    if (!Array.isArray(list)) throw new Error("INVALID_GITHUB_ISSUE_LIST");
    existing.push(...list.filter((issue) => !issue.pull_request && issue.user?.login === "github-actions[bot]" &&
      issue.body?.startsWith(reviewIssueMarker)));
    if (list.length < 100) break;
  }
  if (existing.length > 1) throw new Error("MULTIPLE_DATA_REVIEW_TRACKING_ISSUES");
  const issue = existing[0];
  if (!report.candidateCoverage && issue?.body?.includes(candidateMarker))
    throw new Error("LEGACY_REPORT_CANNOT_REPLACE_CANDIDATE_COVERAGE");
  if (!report.referenceCoverage && issue?.body?.includes(referenceMonitorMarker))
    throw new Error("LEGACY_REPORT_CANNOT_REPLACE_REFERENCE_COVERAGE");
  if (!issue && report.status === "clear") return { action: "clear" };
  const body = issueBody(report, options.runUrl);
  const title = report.status === "clear" ? "Customs data review: resolved" :
    `Customs data review: ${report.status === "due" ? "review required" : "upcoming deadlines"}`;
  if (!issue) {
    const created = await request("/issues", "POST", { title, body }) as Issue;
    if (!Number.isInteger(created.number)) throw new Error("INVALID_CREATED_REVIEW_ISSUE");
    return { action: "created", issueNumber: created.number };
  }
  if (report.status === "clear") {
    if (issue.state === "closed") return { action: "clear", issueNumber: issue.number };
    await request(`/issues/${issue.number}`, "PATCH", { title, body, state: "closed", state_reason: "completed" });
    return { action: "closed", issueNumber: issue.number };
  }
  // Notify before recording the new fingerprint, so a failed comment is retried next run.
  if (issue.state !== "closed" && !issue.body?.includes(`<!-- review-fingerprint:${fingerprint(report)} -->`))
    await request(`/issues/${issue.number}/comments`, "POST", {
      body: `[Data review](${options.runUrl}) updated on ${report.date} (JST). Status: **${report.status}**.\n\n${deadlineTable(report)}`,
    });
  await request(`/issues/${issue.number}`, "PATCH", { title, body, state: "open" });
  return { action: issue.state === "closed" ? "reopened" : "updated", issueNumber: issue.number };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await updateReviewIssue(JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8")), {
    repository: process.env.GITHUB_REPOSITORY ?? "", token: process.env.GITHUB_TOKEN ?? "",
    runUrl: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
  });
  console.log(JSON.stringify(result));
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Data review issue: ${result.action}${result.issueNumber ? " #" + result.issueNumber : ""}.\n`);
}
