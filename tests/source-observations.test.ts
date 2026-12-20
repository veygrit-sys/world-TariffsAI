import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyObservations,
  emptyLedger,
  mergeObservationLedgers,
  parseObservationLedger,
  sourceReadiness,
  watchCountries,
  type AcquisitionResult,
} from "../src/source-observations.ts";
import { acquisitionCountries } from "../src/tariff-source-registry.ts";
import { parsePublishedSchedule, publishedScheduleLookup } from "../scripts/us-published-schedule.ts";

const start = Date.UTC(2026, 11, 7);
const hour = (v: number) => new Date(start + v * 3600000);
const sample: AcquisitionResult = {
  country: "US",
  status: "acquired_for_review",
  edition: "v1",
  assets: [
    { kind: "index", url: "https://www.usitc.gov/index", sha256: "a".repeat(64) },
    {
      kind: "base_schedule",
      url: "https://www.usitc.gov/sites/default/files/tata/hts/hts_2026_revision_23_json.json",
      sha256: "b".repeat(64),
    },
  ],
  failures: [],
};
const receipt = (time: number, row: AcquisitionResult) => ({
  startedAt: hour(time).toISOString(),
  results: [row],
});

test("a current observation must match the reviewed revision and expires at the boundary", () => {
  const first = applyObservations(emptyLedger(), receipt(0, sample));
  const hash = first.countries.US!.fingerprint!;
  assert.equal(sourceReadiness(first, "US", undefined, hour(1)).status, "review_required");
  assert.equal(sourceReadiness(first, "US", hash, hour(1)).status, "current");
  assert.equal(sourceReadiness(first, "US", hash, hour(12)).status, "stale");
  assert.equal(sourceReadiness(first, "US", hash, hour(-1)).status, "stale");
  assert.equal(sourceReadiness(first, "JP", hash, hour(1)).status, "unobserved");
  const reordered = {
    ...sample,
    assets: [sample.assets[1]!, { ...sample.assets[0]!, sha256: "c".repeat(64) }],
  };
  const same = applyObservations(first, receipt(6, reordered));
  assert.equal(same.countries.US!.result, "unchanged");
  assert.equal(same.countries.US!.changedAt, hour(0).toISOString());
  const changed = applyObservations(same, receipt(12, { ...sample, edition: "v2" }));
  assert.equal(changed.countries.US!.result, "changed");
  assert.equal(sourceReadiness(changed, "US", hash, hour(12)).status, "review_required");
  assert.deepEqual(applyObservations(changed, receipt(6, sample)), changed);
  const tampered = structuredClone(changed);
  tampered.countries.US!.documents[0]!.sha256 = "f".repeat(64);
  assert.throws(() => parseObservationLedger(tampered), /DIGEST/);
});

test("a partial acquisition retains the last good document but immediately holds its use", () => {
  const first = applyObservations(emptyLedger(), receipt(0, sample));
  const partial = applyObservations(
    first,
    receipt(1, {
      ...sample,
      status: "incomplete",
      failures: [{ url: sample.assets[1]!.url, reason: "HTTP_503" }],
    }),
  );
  assert.equal(partial.countries.US!.observedAt, hour(0).toISOString());
  assert.deepEqual(partial.countries.US!.documents, first.countries.US!.documents);
  assert.equal(sourceReadiness(partial, "US", first.countries.US!.fingerprint!, hour(1)).status, "failed");
  const recovered = applyObservations(partial, receipt(2, sample));
  assert.equal(sourceReadiness(recovered, "US", first.countries.US!.fingerprint!, hour(2)).status, "current");
  const manual = applyObservations(
    first,
    receipt(3, { ...sample, country: "AD", assets: [], status: "reference_only" }),
  );
  assert.equal(sourceReadiness(manual, "AD", undefined, hour(4)).status, "manual");
  assert.throws(() => applyObservations(first, receipt(3, { ...sample, country: "KP" })), /COUNTRY/);
});

test("the daily rotation covers every registered downloadable destination", () => {
  const all = new Map<string, number>();
  for (let i = 0; i < 4; i++)
    for (const country of watchCountries(hour(i * 6))) all.set(country, (all.get(country) ?? 0) + 1);
  assert.deepEqual([...all.keys()].sort(), acquisitionCountries.filter((c) => c !== "KP").sort());
  for (const [country, count] of all) assert.equal(count, ["JP", "CN", "US"].includes(country) ? 4 : 1);
});

test("a missed six-hour slot is recovered even if the next run has its own failures", () => {
  let prior = emptyLedger();
  for (let i = 0; i < 4; i++) {
    prior = applyObservations(prior, { startedAt: hour(i * 6).toISOString(),
      results: watchCountries(hour(i * 6)).map(country => ({ ...sample, country })) });
  }
  // The slot at hour 24 did not run. At hour 30 the next regular group is due.
  const selected = watchCountries(hour(30), prior);
  const expected = new Set([...watchCountries(hour(24)), ...watchCountries(hour(30))]);
  assert.equal(selected.length, expected.size);
  assert.deepEqual(new Set(selected), expected);
  const next = applyObservations(prior, { startedAt: hour(30).toISOString(),
    results: selected.map(country => ({ ...sample, country })) });
  assert.deepEqual(watchCountries(hour(36), next), watchCountries(hour(36)));
});

test("catch-up is bounded and distinct from transient retries and publisher review", () => {
  const due = watchCountries(hour(48));
  const other = acquisitionCountries.filter(c => c !== "KP" && !due.includes(c));
  const cap = Math.ceil((acquisitionCountries.filter(c => c !== "KP").length - 3) / 4);
  let prior = emptyLedger();
  for (const [i, country] of other.slice(0, cap + 1).entries())
    prior = applyObservations(prior, receipt(i / 10, { ...sample, country }));
  const reasons = ["SOURCE_HTTP_403", "SOURCE_HTTP_404", "UNEXPECTED_SOURCE_MEDIA", "SOURCE_TIMEOUT",
    "SOURCE_HTTP_503", "SOURCE_TRANSPORT_FAILED", "SOURCE_BODY_READ_FAILED", "SOURCE_TIMEOUT"];
  const failed = other.slice(cap + 1, cap + 1 + reasons.length);
  for (const [i, country] of failed.entries()) {
    prior = applyObservations(prior, receipt(i === 7 ? 47 : 30 + i, { ...sample, country,
      status: "incomplete", assets: [], failures: [{ url: sample.assets[1]!.url, reason: reasons[i]! }] }));
  }
  assert.deepEqual(watchCountries(hour(48), prior), [...due, ...other.slice(0, cap), ...failed.slice(3, 6)]);
});

test("US lookup binds the official bytes, preserves empty rate cells, and refuses stale or substituted sources", async (t) => {
  const original = [
    { htsno: "9617.00", description: "Synthetic heading", general: "", special: "", other: "" },
    {
      htsno: "9617.00.10.00",
      description: "Synthetic subdivision",
      general: "4.5%",
      special: "Free (X)",
      other: "10%",
      units: ["No."],
      footnotes: ["test"],
    },
  ];
  const bytes = Buffer.from(JSON.stringify(original)),
    sha256 = createHash("sha256").update(bytes).digest("hex");
  const dir = mkdtempSync(join(tmpdir(), "workbench-us-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, sha256), bytes);
  const row = { ...sample, assets: [{ ...sample.assets[1]!, sha256 }] };
  const ledger = applyObservations(emptyLedger(), receipt(0, row));
  const lookup = publishedScheduleLookup(dir);
  const result = await lookup("9617.00", ledger, hour(1));
  assert.equal(result.matches, 2);
  assert.equal(result.applicableRate, null);
  assert.equal(result.lines[0]!.general, null);
  assert.equal(result.lines[1]!.general, "4.5%");
  assert.equal(result.lines[1]!.hasNotes, true);
  assert.equal((await lookup("9617001000", ledger, hour(1))).matches, 1);
  assert.equal((await lookup("960910", ledger, hour(1))).matches, 0);
  await assert.rejects(lookup("9617", ledger, hour(1)), /INVALID_US_TARIFF_CODE/);
  await assert.rejects(lookup("961700", ledger, hour(12)), /CURRENT_US/);
  assert.throws(() => parsePublishedSchedule(bytes, "f".repeat(64)), /CHECKSUM/);
  const malicious = applyObservations(
    emptyLedger(),
    receipt(0, { ...row, assets: [{ ...row.assets[0]!, url: "https://example.com/hts.json" }] }),
  );
  await assert.rejects(publishedScheduleLookup(dir)("961700", malicious, hour(1)), /NOT_PERMITTED/);
  await assert.rejects(lookup("961700", malicious, hour(1)), /NOT_PERMITTED/);
});

test("an incomplete attempt exposes available material separately and rejects a filtered receipt as a country baseline", () => {
  const partial = applyObservations(emptyLedger(), receipt(0, { ...sample, status: "incomplete",
    failures: [{ url: sample.assets[1]!.url, reason: "SOURCE_HTTP_503" }] }));
  const info = sourceReadiness(partial, "US", undefined, hour(0));
  assert.equal(info.status, "failed");
  assert.equal(info.partialDocumentCount, 1);
  assert.deepEqual(info.partialSourceUrls, [sample.assets[1]!.url]);
  assert.equal(info.documentCount, 0);
  assert.equal(info.fingerprint, null);
  const good = applyObservations(partial, receipt(1, sample));
  assert.equal(sourceReadiness(good, "US", undefined, hour(1)).partialDocumentCount, 0);
  assert.throws(() => applyObservations(partial, { ...receipt(1, sample), selectedSourceIds: ["one_chapter"] }), /FULL_COUNTRY_RECEIPT_REQUIRED/);
});

test("a matching hash for guidance, historical material or a single item never satisfies country-wide readiness", () => {
  for (const [kind, status] of Object.entries({
    nomenclature_reference: "reference_only", territorial_scope: "reference_only", bound_schedule: "reference_only",
    preferential_schedule: "reference_only", historical_schedule: "reference_only", customs_guidance: "reference_only",
    statistical_reference: "reference_only", publication_index: "reference_only", partial_schedule: "limited_coverage",
    policy_notice: "limited_coverage", policy_attachment: "limited_coverage",
  })) {
    const row = { ...sample, assets: [{ ...sample.assets[1]!, kind }] };
    const first = applyObservations(emptyLedger(), receipt(0, row));
    assert.equal(sourceReadiness(first, "US", first.countries.US!.fingerprint!, hour(1)).status, status);
  }
});

test("daily sources become stale at 36 hours even with a previously approved fingerprint", () => {
  const ledger = applyObservations(emptyLedger(), receipt(0, { ...sample, country: "FR" }));
  const hash = ledger.countries.FR!.fingerprint!;
  assert.equal(sourceReadiness(ledger, "FR", hash, hour(35)).status, "current");
  assert.equal(sourceReadiness(ledger, "FR", hash, hour(36)).status, "stale");
});

test("a newer failed monitor can retain an independently verified bootstrap without approving the country", () => {
  const seed = applyObservations(emptyLedger(), receipt(0, sample));
  const later = applyObservations(emptyLedger(), receipt(1, { ...sample, assets: [], status: "incomplete" }));
  const merged = mergeObservationLedgers(seed, later);
  assert.equal(merged.countries.US!.attemptedAt, hour(1).toISOString());
  assert.equal(merged.countries.US!.fingerprint, seed.countries.US!.fingerprint);
  assert.equal(sourceReadiness(merged, "US", seed.countries.US!.fingerprint!, hour(2)).status, "failed");
  assert.deepEqual(mergeObservationLedgers(later, seed), merged);
});

test("the watcher preserves its failure signal and reports affected countries even on metadata success", t => {
  const dir = mkdtempSync(join(tmpdir(), "watch-summary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "report.json"), state = join(dir, "ledger.json"), summary = join(dir, "summary.md");
  const prior = applyObservations(emptyLedger(), receipt(0, sample));
  writeFileSync(state, JSON.stringify(prior));
  const failures = [{ url: sample.assets[1]!.url, reason: "SOURCE_HTTP_503" }];
  writeFileSync(file, JSON.stringify({ ...receipt(1, { ...sample, status: "incomplete", failures }),
    status: "acquired_for_review" }));
  const run = spawnSync(process.execPath, ["scripts/watch-official-sources.ts", "--state", state, "--receipt", file], {
    cwd: new URL("../", import.meta.url), env: { ...process.env, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8",
  });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stdout, /^US\tincomplete\t/);
  assert.match(readFileSync(summary, "utf8"), /SOURCE_HTTP_503 \| US/);
  const saved = parseObservationLedger(JSON.parse(readFileSync(state, "utf8")));
  assert.equal(saved.countries.US!.fingerprint, prior.countries.US!.fingerprint);
  assert.equal(saved.countries.US!.result, "incomplete");
});
