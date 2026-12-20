import { appendFile, readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { loadDataset } from "../src/dataset.ts";
import { reviewSummary } from "./classification-recheck.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { classificationRollout } from "../src/classification-rollout.ts";
import { parseObservationLedger } from "../src/source-observations.ts";
import { publicationCoverage, sourceCoverageForCountry } from "../src/tariff-source-directory.ts";

const { values } = parseArgs({ options: { observations: { type: "string" }, output: { type: "string" } } });
if (!values.observations || !values.output) throw new Error("OBSERVATIONS_AND_OUTPUT_REQUIRED");
const ledger = parseObservationLedger(JSON.parse(await readFile(values.observations, "utf8")));
const data = loadDataset();
const catalog = loadClassificationCatalog({}, data);
const report = classificationRollout({ hsEdition: "all", limit: 250 }, catalog, data);
const roles = { base_schedule: "基本関税表", partial_schedule: "一部品目・範囲の税表",
  policy_only: "措置・手続の公表文", reference_only: "分類・協定・統計等の参考資料", manual: "手動照会" };
const rows: (string | number)[][] = [["国・地域コード", "国・地域", "登録資料の範囲", "直近の取得結果", "最終試行UTC",
  "今回取得できた文書数", "最後に一式を取得した日時UTC", "取得失敗理由", "照合可能な品目分類ルール数", "分類根拠の版", "分類根拠の評価日JST"]];
for (const d of report.destinations.filter(r => r.status !== "excluded")) {
  const observation = ledger.countries[d.country];
  const complete = observation && ["baseline", "changed", "unchanged"].includes(observation.result);
  const count = complete ? observation.documents.length : observation?.partialDocuments?.length ?? 0;
  const status = complete ? "登録資料一式を取得" : count ? "一部取得" : observation ? "取得できず" : "未観測";
  rows.push([d.country, d.nameJa, roles[publicationCoverage(sourceCoverageForCountry(d.country))], status,
    observation?.attemptedAt ?? "", count, observation?.observedAt ?? "",
    [...new Set(observation?.failures.map(f => f.reason))].join(" / "),
    d.activeRuleCount, d.hsEditions.join(" / "), report.reviewedOn]);
}
const csv = rows.map(row => row.map(value => '"' + String(value).replaceAll('"', '""') + '"').join(",")).join("\n");
await writeFile(values.output, csv + "\n");

// The scheduled source watch retains its existing CSV and approval boundary.
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, reviewSummary(catalog, ledger, data, report.reviewedOn));
}
