import assert from "node:assert/strict";
import test from "node:test";
import { createDataReviewReport } from "../src/data-review.ts";
import { parseNotificationReport, reviewIssueMarker, updateReviewIssue } from "../scripts/update-review-issue.ts";
import { data } from "./helpers.ts";

const base = { ...data, customsFeeReferences: [], importControlReferences: [], sources: [], rules: [] };

function report(date = "2026-11-18") {
  return createDataReviewReport({ ...base, sources: [{ id: "source", title: "source",
    url: "https://example.test/source", checkedOn: "2026-11-01", reviewBy: "2026-11-20", verification: "primary_rechecked" }] }, { date });
}
function github() {
  const issues: { number: number; body: string; state: string; user: { login: string } }[] = [];
  const calls: { method: string; path: string; body?: any }[] = [];
  const comments: string[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (method === "GET") return Response.json(issues);
    if (path.endsWith("/comments")) { comments.push(body.body); return Response.json({ id: comments.length }); }
    if (method === "POST") {
      const issue = { number: 41, body: body.body, state: "open", user: { login: "github-actions[bot]" } };
      issues.push(issue); return Response.json(issue);
    }
    Object.assign(issues[0]!, body);
    return Response.json(issues[0]);
  };
  return { issues, calls, comments, options: { repository: "owner/repo", token: "test-token", runUrl: "https://github.com/owner/repo/actions/runs/123", fetch } };
}

test("notifier creates one issue, updates unchanged runs without comments, alerts on changed review state", async () => {
  const api = github();
  assert.deepEqual(await updateReviewIssue(report(), api.options), { action: "created", issueNumber: 41 });
  assert.ok(api.issues[0]?.body.startsWith(reviewIssueMarker));
  assert.deepEqual(await updateReviewIssue(report("2026-11-19"), api.options), { action: "updated", issueNumber: 41 });
  assert.equal(api.issues.length, 1);
  assert.equal(api.comments.length, 0);
  await updateReviewIssue(report("2026-11-20"), api.options);
  assert.equal(api.comments.length, 1);
  assert.match(api.comments[0]!, /\*\*due\*\*/);
  await updateReviewIssue(report("2026-11-21"), api.options);
  assert.equal(api.comments.length, 2);
  assert.match(api.comments[1]!, /Primary sources \| 1 \| 0 \| 0/);
  await updateReviewIssue(report("2026-11-22"), api.options);
  assert.equal(api.comments.length, 2);
});

test("review resolution closes the issue; repeated clear is inert; recurrence reopens the same issue", async () => {
  const api = github();
  const clear = createDataReviewReport(base, { date: "2026-11-18" });
  assert.deepEqual(await updateReviewIssue(clear, api.options), { action: "clear" });
  assert.equal(api.calls.length, 1);
  await updateReviewIssue(report(), api.options);
  assert.deepEqual(await updateReviewIssue(clear, api.options), { action: "closed", issueNumber: 41 });
  assert.equal(api.issues[0]?.state, "closed");
  const mutations = api.calls.filter(({ method }) => method !== "GET").length;
  await updateReviewIssue(clear, api.options);
  assert.equal(api.calls.filter(({ method }) => method !== "GET").length, mutations);
  assert.deepEqual(await updateReviewIssue(report(), api.options), { action: "reopened", issueNumber: 41 });
  assert.equal(api.issues.length, 1);
  assert.equal(api.issues[0]?.state, "open");
});

test("malformed or contradictory reports cannot clear or modify an issue", async () => {
  const api = github();
  for (const invalid of [null, {}, { ...report(), primarySourcesDue: undefined }, { ...report(), status: "clear" },
    { ...report(), primarySourcesUpcoming: [{ id: "@someone", reviewBy: "2026-11-20" }] },
    { ...report(), primarySourcesUpcoming: [{ id: "source", reviewBy: "bad" }] }]) {
    assert.throws(() => parseNotificationReport(invalid), /DATA_REVIEW_REPORT/);
    await assert.rejects(updateReviewIssue(invalid, api.options), /DATA_REVIEW_REPORT/);
  }
  assert.equal(api.calls.length, 0);
});

test("GitHub API failures are explicit and do not close the existing alert", async () => {
  const api = github();
  await updateReviewIssue(report(), api.options);
  await assert.rejects(updateReviewIssue(report(), { ...api.options, fetch: async () => new Response("denied", { status: 403 }) }),
    /DATA_REVIEW_GITHUB_API_FAILED_403/);
  assert.equal(api.issues[0]?.state, "open");
});

test("ambiguous duplicate tracking issues fail rather than updating unrelated records", async () => {
  const api = github();
  await updateReviewIssue(report(), api.options);
  api.issues.push({ ...api.issues[0]!, number: 42 });
  await assert.rejects(updateReviewIssue(report(), api.options), /MULTIPLE_DATA_REVIEW_TRACKING_ISSUES/);
});

function classificationReport(date = "2026-11-18", rules: typeof data.rules = []) {
  return createDataReviewReport({ ...base, rules }, { date, classificationSources: [{
    id: "classification-source", title: "Classification source", url: "https://example.test/classification",
    kind: "classification_ruling", countries: ["JP"], direction: "import", hsEdition: "HS2022",
    checkedOn: "2026-11-01", reviewBy: "2026-12-01", effectiveFrom: "2026-11-01",
    effectiveThrough: "2026-11-20", terms: "Synthetic source",
  }] });
}

test("classification warnings create and retain an alert until catalog problems are resolved", async () => {
  const api = github();
  const upcoming = classificationReport();
  assert.equal(upcoming.status, "upcoming");
  await updateReviewIssue(upcoming, api.options);
  assert.match(api.issues[0]!.body, /Upcoming classification sources/);
  assert.match(api.issues[0]!.body, /catalog end 2026-11-20/);
  await updateReviewIssue(classificationReport("2026-11-20"), api.options);
  assert.match(api.issues[0]!.body, /Classification sources due today/);
  assert.equal(api.comments.length, 1);
  const invalid = { ...classificationReport("2026-11-20"), classificationSourcesDue: [] };
  await assert.rejects(updateReviewIssue(invalid, api.options), /DATA_REVIEW_REPORT/);
  assert.equal(api.issues[0]!.state, "open");
  const resolved = createDataReviewReport(base, { date: "2026-11-20", classificationSources: [] });
  assert.equal((await updateReviewIssue(resolved, api.options)).action, "closed");
});

test("v2 classification fields cannot be omitted or downgraded; unextended v1 reports remain accepted", () => {
  const current = classificationReport();
  const missing: Record<string, unknown> = { ...current };
  delete missing.classificationSourcesUpcoming;
  assert.throws(() => parseNotificationReport(missing), /DATA_REVIEW_REPORT/);
  assert.throws(() => parseNotificationReport({ ...current, reportVersion: 1 }), /DATA_REVIEW_REPORT/);
  const legacy: Record<string, unknown> = { ...report(), reportVersion: 1 };
  for (const key of ["classificationSourcesDue", "classificationSourcesDueToday", "classificationSourcesExpired", "classificationSourcesUpcoming", "unobservedClassificationSources", "classificationScope", "referenceCoverage"])
    delete legacy[key];
  const parsed = parseNotificationReport(legacy);
  assert.equal(parsed.reportVersion, 2);
  assert.equal(parsed.classificationScope, "not_supplied");
  assert.deepEqual(parsed.classificationSourcesDue, []);
  assert.equal(parseNotificationReport(parsed).status, parsed.status);
  assert.equal(legacy.reportVersion, 1, "legacy input is not mutated");
});

test("classification deadline metadata and partition membership must agree", () => {
  const current = classificationReport();
  for (const patch of [
    { dueOn: "2026-11-21" }, { effectiveThrough: "bad" }, { dueOn: "2026-11-20", reviewBy: "2026-11-19" },
  ]) {
    const invalid = { ...current, classificationSourcesUpcoming: [{ ...current.classificationSourcesUpcoming[0]!, ...patch }] };
    assert.throws(() => parseNotificationReport(invalid), /DATA_REVIEW_REPORT/);
  }
  const wrongPartition = { ...current, classificationSourcesDueToday: current.classificationSourcesUpcoming };
  assert.throws(() => parseNotificationReport(wrongPartition), /DATA_REVIEW_REPORT/);
  const today = classificationReport("2026-11-20");
  const conflicts = { ...today, classificationSourcesDueToday: [
    { ...today.classificationSourcesDueToday[0]!, reviewBy: "2026-11-30" },
  ] };
  assert.throws(() => parseNotificationReport(conflicts), /INCONSISTENT_DATA_REVIEW_REPORT/);
});

test("a record cannot be both due and upcoming even with different review dates", async () => {
  const api = github();
  const today = report("2026-11-20");
  const conflicting = { ...today, primarySourcesUpcoming: [
    { ...today.primarySourcesDueToday[0]!, reviewBy: "2026-11-21" },
  ] };
  await assert.rejects(updateReviewIssue(conflicting, api.options), /INCONSISTENT_DATA_REVIEW_REPORT/);
  assert.equal(api.calls.length, 0);
});

test("reference alerts identify covered countries, persist through source refresh and deduplicate unchanged runs", async () => {
  const api = github();
  const fee = { ...data.customsFeeReferences![0]!, id: "fee_jp", countries: ["JP"], referenceThrough: "2026-11-15" };
  const dataset = { ...base, customsFeeReferences: [fee] };
  const snapshot = createDataReviewReport(dataset, { date: "2026-11-18" });
  await updateReviewIssue(snapshot, api.options);
  assert.match(api.issues[0]!.body, /Customs fee reference windows \(1\)/);
  assert.match(api.issues[0]!.body, /fee_jp.*JP.*expired.*2026-11-15/);
  await updateReviewIssue(createDataReviewReport(dataset, { date: "2026-11-19" }), api.options);
  assert.equal(api.comments.length, 0);
  const future = { ...dataset, customsFeeReferences: [{ ...fee, referenceThrough: "2026-12-15" }] };
  assert.equal((await updateReviewIssue(createDataReviewReport(future, { date: "2026-11-19" }), api.options)).action, "closed");
});

test("scope, version, data and inclusive dates must agree before a coverage notification", async () => {
  const api = github();
  const snapshot = createDataReviewReport(data, { date: "2026-11-25" });
  const coverage = snapshot.referenceCoverage!;
  const row = coverage.warnings[0]!;
  for (const invalid of [
    { ...snapshot, referenceCoverage: undefined }, { ...snapshot, reportVersion: 2 },
    ...[{ ...row, status: "ends_today" }, { ...row, countries: ["JP", "JP"] }, { ...row, referenceThrough: "bad" }]
      .map(bad => ({ ...snapshot, referenceCoverage: { ...coverage, warnings: [bad] } })),
    { ...snapshot, referenceCoverage: { ...coverage, warnings: [row, row] } },
  ]) await assert.rejects(updateReviewIssue(invalid, api.options), /DATA_REVIEW_REPORT/);
  await assert.rejects(updateReviewIssue(createDataReviewReport(data, { date: "2026-11-25", referenceCountry: "JP" }), api.options), /FILTERED_REPORT/);
  assert.equal(api.calls.length, 0);
  await updateReviewIssue(snapshot, api.options);
  const legacy: Record<string, unknown> = { ...createDataReviewReport(base, { date: "2026-11-25" }), reportVersion: 2 };
  delete legacy.referenceCoverage;
  assert.equal(parseNotificationReport(legacy).reportVersion, 2);
  await assert.rejects(updateReviewIssue(legacy, api.options), /LEGACY_REPORT/);
  assert.equal(api.issues[0]!.state, "open");
});

test("a standing coverage warning does not mask a newly due or expired primary source", async () => {
  const api = github();
  const dataset = { ...base, customsFeeReferences: [data.customsFeeReferences![0]!], sources: [{
    id: "upcoming", title: "Source", url: "https://example.test/source", verification: "primary_rechecked" as const,
    checkedOn: "2026-11-14", reviewBy: "2026-11-20",
  }] };
  for (const date of ["2026-11-19", "2026-11-20", "2026-11-20", "2026-11-21", "2026-11-22"]) {
    const result = createDataReviewReport(dataset, { date });
    assert.equal(result.status, "due");
    await updateReviewIssue(result, api.options);
  }
  assert.equal(api.comments.length, 2);
  assert.match(api.comments[0]!, /2026-11-20/);
  assert.match(api.comments[1]!, /2026-11-21/);
  assert.match(api.issues[0]!.body, /Customs fees \| 1 \| 0 \| 0/);
});

test("rule and catalog expirations each alert once under a standing due status", async () => {
  const api = github();
  const rules = Array.from({ length: 22 }, (_, i) => ({
    ...data.rules[0]!, id: "rule-" + i, reviewBy: i === 0 ? "2026-11-22" : "2026-11-15",
  }));
  for (const date of ["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24"]) {
    const snapshot = classificationReport(date, rules);
    await updateReviewIssue(snapshot, api.options);
    snapshot.activeRulesDue.reverse();
    snapshot.activeRulesExpired.reverse();
    await updateReviewIssue(snapshot, api.options);
  }
  assert.equal(api.comments.length, 3);
  assert.match(api.comments[0]!, /Classification sources \| 1 \| 0 \| 0/);
  assert.match(api.comments[1]!, /Current rules \| 21 \| 1 \| 0/);
  assert.match(api.comments[2]!, /Current rules \| 22 \| 0 \| 0/);
  assert.match(api.issues[0]!.body, /Expired current rules \(22\)/);
  assert.match(api.issues[0]!.body, /2 more/);
});

test("v4 projections track actual JST expiry, retain alternatives and reject a silent downgrade", async () => {
  const { spawnSync } = await import("node:child_process");
  const snapshot = (date: string) => {
    const result = spawnSync(process.execPath, ["scripts/review.ts", "--date", date], {
      cwd: new URL("../", import.meta.url), encoding: "utf8",
    });
    assert.equal(result.status, 2, result.stderr);
    return parseNotificationReport(JSON.parse(result.stdout));
  };
  const start = snapshot("2026-12-21");
  const latest = snapshot("2026-12-28");
  const next = snapshot("2026-12-29");
  const end = snapshot("2026-12-31");
  const rollover = snapshot("2027-01-01");
  assert.equal(start.reportVersion, 4);
  assert.equal(start.classificationSourcesExpired.length, 271);
  const monitor = start.candidateCoverage!;
  assert.equal(monitor.originalsPending.length, 2);
  assert.equal(monitor.productQuestions.reviewBy, "2026-12-31");
  assert.deepEqual(monitor.current, { sources: 271, rules: 664, destinations: 234, references: 37 });
  assert.deepEqual(monitor.current, latest.candidateCoverage!.current);
  for (const [through, actual] of [["2026-12-28", next], ["2026-12-31", rollover]] as const)
    assert.deepEqual(monitor.deadlines.find(row => row.through === through)!.after, actual.candidateCoverage!.current);
  assert.deepEqual(next.candidateCoverage!.current, end.candidateCoverage!.current);
  assert.equal(rollover.candidateCoverage!.current.references, 0);
  const api = github();
  for (const bad of [{...start, candidateCoverage: undefined}, {...start, reportVersion: 3},
      {...start, candidateCoverage: {...monitor, deadlines: []}},
      {...start, candidateCoverage: {...monitor, originalsPending: ["@invalid"]}},
      {...start, candidateCoverage: {...monitor, current: {...monitor.current, rules: 665}}}])
    await assert.rejects(updateReviewIssue(bad, api.options), /INVALID_DATA_REVIEW_REPORT/);
  assert.equal(api.calls.length, 0);
  await updateReviewIssue(start, api.options);
  assert.match(api.issues[0]!.body, /After 2026-12-28/);
  assert.match(api.issues[0]!.body, /original retrieval pending/);
  await updateReviewIssue(start, api.options);
  assert.equal(api.comments.length, 0);
  await assert.rejects(updateReviewIssue(report(), api.options), /LEGACY_REPORT_CANNOT_REPLACE_CANDIDATE/);
  await updateReviewIssue(latest, api.options);
  assert.match(api.issues[0]!.body, /After 2026-12-28 \(due today\)/);
  await updateReviewIssue(end, api.options);
  assert.match(api.issues[0]!.body, /product questions: due today/);
  await updateReviewIssue(rollover, api.options);
  assert.match(api.issues[0]!.body, /product questions: expired/);
  assert.equal(api.comments.length, 3);
});
