import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { acquisitionCountries } from "../src/tariff-source-registry.ts";
import { acquireTariffSources } from "./acquire-tariff-sources.ts";
import {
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
if (report.status !== "acquired_for_review") process.exitCode = 2;
