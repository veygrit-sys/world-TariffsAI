import { createHash } from "node:crypto";
import { readFileSync, realpathSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  reconcileInvoice,
  type InvoiceEstimate,
  type InvoiceReconciliationInput,
} from "../src/invoice-reconciliation.ts";

const providers = ["veygrit", "descartes", "e2open", "avalara"] as const;
const routes = ["JP-US", "US-JP", "JP-CN", "CN-JP", "CN-US", "US-CN"];
const digest = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
function local(folder: string, name: string): Buffer {
  check(
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name),
    "invalid local evidence filename",
  );
  const file = realpathSync(join(folder, name));
  check(
    dirname(file) === realpathSync(folder) &&
      statSync(file).size <= 64 * 1024 * 1024,
    "invalid evidence file",
  );
  return readFileSync(file);
}
function read<T>(folder: string, name: string): T {
  return JSON.parse(local(folder, name).toString("utf8")) as T;
}
type Ref = { file: string; sha256: string };
function evidence(folder: string, ref: Ref) {
  check(
    ref && digest(local(folder, ref.file)) === ref.sha256,
    "missing or mismatched evidence",
  );
}
type Scenario = {
  orderId: string;
  dispatch: string;
  destination: string;
  merchandiseOrigin: string;
  entryDate: string;
  currency: string;
  incoterm: string;
  product: string;
  customsValue: string;
  mode: "live" | "test";
  approvedForValidation: boolean;
};
type Actual = {
  scenarioSha256: string;
  finalCode: string;
  clearance: Ref;
  invoiceDocument: Ref;
  invoice: Omit<InvoiceReconciliationInput["invoice"], "estimateId">;
};
type Quote = {
  scenarioSha256: string;
  code: string;
  quoteDocument: Ref;
  estimate: InvoiceEstimate;
};

export function comparePrivateCase(folder: string) {
  const scope = read<Scenario>(folder, "scenario.json");
  const scopeHash = digest(local(folder, "scenario.json"));
  const route = scope.dispatch + "-" + scope.destination;
  check(
    routes.includes(route) &&
      scope.approvedForValidation === true &&
      ["live", "test"].includes(scope.mode) &&
      /^[A-Z]{2}$/.test(scope.merchandiseOrigin) &&
      /^[A-Z]{3}$/.test(scope.currency) &&
      ["DAP", "DDP"].includes(scope.incoterm) &&
      /^\d{4}-\d{2}-\d{2}$/.test(scope.entryDate) &&
      typeof scope.product === "string" &&
      scope.product.trim() &&
      /^[0-9]+(?:\.[0-9]{1,4})?$/.test(scope.customsValue) &&
      typeof scope.orderId === "string" &&
      scope.orderId.trim(),
    "incomplete comparison scope",
  );
  const actual = read<Actual>(folder, "actual.json");
  check(
    scopeHash === actual.scenarioSha256 &&
      /^[0-9]{7,12}$/.test(actual.finalCode) &&
      actual.invoice.orderId === scope.orderId &&
      actual.invoice.currency === scope.currency,
    "actual declaration or invoice scope mismatch",
  );
  evidence(folder, actual.clearance);
  evidence(folder, actual.invoiceDocument);
  const files = new Set(readdirSync(folder));
  const quotes = providers.flatMap((provider) => {
    if (!files.has(provider + ".json")) return [];
    const q = read<Quote>(folder, provider + ".json");
    check(
      q.scenarioSha256 === scopeHash &&
        q.estimate.orderId === scope.orderId &&
        q.estimate.currency === scope.currency &&
        /^\d{6,12}$/.test(q.code) &&
        q.estimate.issuedOn <= scope.entryDate,
      "quote scope mismatch",
    );
    evidence(folder, q.quoteDocument);
    const result = reconcileInvoice({
      estimate: q.estimate,
      invoice: { ...actual.invoice, estimateId: q.estimate.estimateId },
    });
    return [
      {
        provider,
        classificationMatch: q.code === actual.finalCode,
        amounts: result.status,
        differenceTotal: result.differenceTotal,
        components: result.lines.map((l) => ({
          category: l.category,
          status: l.status,
          difference: l.difference,
        })),
      },
    ];
  });
  return {
    route,
    caseKey: digest(Buffer.from(JSON.stringify([route, scope.orderId]))),
    scopeHash,
    mode: scope.mode,
    providers: quotes,
  };
}

export function benchmark(folder: string) {
  const cases = readdirSync(folder, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => comparePrivateCase(join(folder, e.name)));
  check(
    new Set(cases.map((c) => c.caseKey)).size === cases.length,
    "duplicate comparison case",
  );
  const coverage = routes.map((route) => {
    const live = cases.filter((c) => c.route === route && c.mode === "live");
    const compared = providers.slice(1).map((provider) => {
      const cohort = live.filter((c) =>
        ["veygrit", provider].every((id) =>
          c.providers.some(
            (q) => q.provider === id && q.amounts !== "needs_review",
          ),
        ),
      );
      return [
        provider,
        {
          pairedOrders: cohort.length,
          outcomes: Object.fromEntries(
            ["veygrit", provider].map((id) => {
              const quotes = cohort.map((c) =>
                c.providers.find((q) => q.provider === id)!,
              );
              return [
                id,
                {
                  finalCodeMatches: quotes.filter((q) => q.classificationMatch)
                    .length,
                  invoiceMatches: quotes.filter((q) => q.amounts === "matched")
                    .length,
                },
              ];
            }),
          ),
        },
      ];
    });
    return {
      route,
      closedOrders: live.length,
      comparableAgainstVeygrit: Object.fromEntries(compared),
    };
  });
  return { coverage, cases };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  check(
    process.argv.length === 3,
    "supply a private directory containing case folders",
  );
  console.log(JSON.stringify(benchmark(process.argv[2]!), null, 2));
}
