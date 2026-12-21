import { candidateMonitor, candidateStatus, candidateSummary } from "../src/candidate-monitor.ts";
import { productQuestionWindow } from "../src/product-preview.ts";
import { appendFileSync } from "node:fs";
import { ClassificationPreview } from "../src/classification-preview.ts";
import { loadDataset } from "../src/dataset.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { createDataReviewReport, reviewReportSummary } from "../src/data-review.ts";

const args = process.argv.slice(2);
const options: { date?: string; warningDays?: number; referenceCountry?: string } = { warningDays: 30 };
for (let index = 0; index < args.length; index += 2) {
  const flag = args[index];
  const value = args[index + 1];
  if (value === undefined || (flag !== "--date" && flag !== "--warn-days" && flag !== "--reference-country"))
    throw new Error("USAGE: data:review [--date YYYY-MM-DD] [--warn-days 0..90] [--reference-country JP]");
  if (flag === "--date") options.date = value;
  else if (flag === "--reference-country") options.referenceCountry = value;
  else options.warningDays = /^\d+$/.test(value) ? Number(value) : NaN;
}
const data = loadDataset();
const catalog = loadClassificationCatalog(process.env, data);
const report = createDataReviewReport(data, { ...options, classificationSources: catalog.sources });
if (!options.referenceCountry) {
  try {
    const preview = new ClassificationPreview(catalog, data);
    report.candidateCoverage = candidateMonitor(preview, report.date, productQuestionWindow);
    report.reportVersion = 4;
    const status = candidateStatus(report.candidateCoverage, report);
    if (status === "due" || report.status === "clear") report.status = status;
  } catch (err) {
    if (!(err instanceof Error && err.message === "PREVIEW_CATALOG_MISMATCH") ||
        !process.env.VEYGRIT_CLASSIFICATION_CATALOG) throw err;
    // Private catalogs do not share the public preview's evidence or its forecast.
  }
}
console.log(JSON.stringify(report, null, 2));
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [reviewReportSummary(report),
    candidateSummary(report) || "Global candidate review omitted for this scope. Existing deadlines still apply.", ""].join("\n"));
if (report.status === "due") process.exitCode = 2;
