import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { acquisitionCountries } from "../src/tariff-source-registry.ts";
import { acquireTariffSources } from "./acquire-tariff-sources.ts";
import {
  type AcquisitionResult,
  applyObservations,
  emptyLedger,
  mergeObservationLedgers,
  parseObservationLedger,
  watchCountries,
} from "../src/source-observations.ts";

const { values } = parseArgs({
  options: {
    state: { type: "string" },
    seed: { type: "string" },
    evidence: { type: "string" },
    countries: { type: "string" },
    receipt: { type: "string" },
    all: { type: "boolean", default: false },
  },
});
if (!values.state || (!values.evidence && !values.receipt))
  throw new Error("STATE_AND_EVIDENCE_OR_RECEIPT_REQUIRED");
const path = resolve(values.state);
let previous = emptyLedger();
try {
  previous = parseObservationLedger(JSON.parse(await readFile(path, "utf8")));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
if (values.seed) {
  const seed = parseObservationLedger(JSON.parse(await readFile(resolve(values.seed), "utf8")));
  previous = mergeObservationLedgers(seed, previous);
}
const now = new Date();
const report = values.receipt
  ? JSON.parse(await readFile(values.receipt, "utf8"))
  : await acquireTariffSources({
      output: values.evidence!,
      countries: values.all ? acquisitionCountries : values.countries?.split(",") ?? watchCountries(now, previous),
      timeoutMs: 60000,
      now,
    });
const next = applyObservations(previous, report);
await mkdir(dirname(path), { recursive: true });
const temporary = path + "." + randomUUID() + ".tmp";
await writeFile(temporary, JSON.stringify(next, null, 2) + "\n", { flag: "wx" });
await rename(temporary, path);
for (const row of report.results) {
  const observed = next.countries[row.country]!;
  console.log(
    [
      row.country,
      observed.result,
      observed.edition ?? "—",
      observed.documents.length,
      observed.partialDocuments?.length ?? 0,
      observed.observedAt ?? "—",
    ].join("\t"),
  );
}
// An incomplete run must still publish the last known good metadata. Report
// source-level failures separately so operators can distinguish a failed
// acquisition from a failure to persist the ledger.
const incomplete = report.results.filter((row: AcquisitionResult) =>
  row.status !== "acquired_for_review" || row.failures.length || !row.assets.some(asset => asset.kind !== "index"));
if (report.status !== "acquired_for_review" || incomplete.length) {
  process.exitCode = 2;
  const reasons = new Map<string, Set<string>>();
  for (const row of incomplete as AcquisitionResult[]) {
    for (const reason of row.failures.length ? row.failures.map(f => f.reason) : ["INCOMPLETE_SOURCE_SET"]) {
      const label = /^[A-Z0-9_]{1,80}$/.test(reason) ? reason : "SOURCE_READ_OR_VALIDATION_FAILED";
      const countries = reasons.get(label) ?? new Set<string>();
      countries.add(row.country);
      reasons.set(label, countries);
    }
  }
  const summary = [
    "### Official source checks", "",
    "Incomplete destinations: " + incomplete.length + " / " + report.results.length + ". Prior complete documents remain on hold.", "",
    "| Reason | Destinations |", "| --- | --- |",
    ...[...reasons].sort(([a], [b]) => a.localeCompare(b)).map(([reason, countries]) =>
      "| " + reason + " | " + [...countries].sort().join(", ") + " |"),
    "", "",
  ].join("\n");
  console.error(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
}
