import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadDataset } from "../src/dataset.ts";
import { validReviewDate } from "../src/data-review.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { ClassificationPreview } from "../src/classification-preview.ts";

const { values } = parseArgs({ options: {
  date: { type: "string" }, country: { type: "string" }, input: { type: "string" },
} });
if ((values.date !== undefined && !validReviewDate(values.date)) ||
    (values.country !== undefined && values.input !== undefined))
  throw new Error("USAGE: evidence-preview [--date YYYY-MM-DD] [--country JP | --input request.json]");
const now = values.date ? new Date(values.date + "T00:00:00+09:00") : new Date();
const data = loadDataset();
const preview = new ClassificationPreview(loadClassificationCatalog(process.env, data), data);
const result = values.input === undefined ? preview.coverage(now, values.country)
  : preview.propose(JSON.parse(readFileSync(values.input, "utf8")), now);
console.log(JSON.stringify(result, null, 2));
