import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyObservations,
  emptyLedger,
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

test("the weekly rotation covers every registered downloadable destination", () => {
  const all = new Map<string, number>();
  for (let i = 0; i < 28; i++)
    for (const country of watchCountries(hour(i * 6))) all.set(country, (all.get(country) ?? 0) + 1);
  assert.deepEqual([...all.keys()].sort(), acquisitionCountries.filter((c) => c !== "KP").sort());
  for (const [country, count] of all) assert.equal(count, ["JP", "CN", "US"].includes(country) ? 28 : 1);
});

test("failed and missed publications are retried without delaying the normal rotation", () => {
  const time = hour(8 * 24),
    due = watchCountries(time);
  const candidates = acquisitionCountries.filter((c) => c !== "KP" && !due.includes(c)).slice(0, 6);
  let prior = emptyLedger();
  for (const [i, country] of candidates.entries()) {
    const row = { ...sample, country };
    prior = applyObservations(
      prior,
      receipt(i === 5 ? 8 * 24 - 1 : i, i === 1 ? row : { ...row, status: "incomplete", assets: [] }),
    );
  }
  const combined = watchCountries(time, prior);
  assert.deepEqual(combined, [...due, ...candidates.slice(0, 3)]);
  assert.ok(!combined.includes(candidates[5]!));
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
