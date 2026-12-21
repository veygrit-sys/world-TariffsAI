import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { loadDataset } from "../src/dataset.ts";
import { loadOperationalTariffCatalog } from "../src/tariffs.ts";
import { searchHsProducts } from "../src/hs-products.ts";
import { ClassificationPreview } from "../src/classification-preview.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { loadClassificationEvents } from "../src/classification-store.ts";
import { prepareWorkbench, previewWorkbenchClassification, type WorkbenchOrder } from "../src/workbench.ts";
import { parseObservationLedger, type ObservationLedger } from "../src/source-observations.ts";
import { publishedScheduleLookup } from "./us-published-schedule.ts";
import { destinationPublications, geographicSample, selectedRoute, workbenchCountries } from "./workbench-geography.ts";
import { regionalCustomsProfile } from "../src/regional-customs.ts";
import { ask } from "../src/assistant.ts";
import { configuredEvidenceSelector } from "../src/ollama.ts";

const root = new URL("../", import.meta.url);
const { values } = parseArgs({
  options: {
    order: { type: "string" },
    "operations-db": { type: "string" },
    "operations-merchant": { type: "string" },
    observations: { type: "string" },
    originals: { type: "string" },
    port: { type: "string", default: "3018" },
  },
});
if (Boolean(values["operations-db"]) !== Boolean(values["operations-merchant"])) throw new Error("OPERATIONS_MERCHANT_AND_DB_REQUIRED");
const execute = promisify(execFile);
const operationsScope = values["operations-db"] && values["operations-merchant"]
  ? ["--db", resolve(values["operations-db"]), "--merchant", values["operations-merchant"]] : [];
function executeWithInput(input: Buffer): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const child = execFile("python3", ["-m", "operations.preview", ...operationsScope, "--path", "/api/operations/import"],
      {cwd: fileURLToPath(root), timeout: 30000, maxBuffer: 1024 * 1024},
      (error, stdout) => error ? reject(error) : resolveOutput(stdout));
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}
const lookupUsPublication = publishedScheduleLookup(values.originals);
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("INVALID_PORT");
const dataset = loadDataset();
const selector = configuredEvidenceSelector();
const catalog = loadClassificationCatalog(process.env, dataset);
const tariffs = loadOperationalTariffCatalog(dataset);
let hsPreview: ClassificationPreview | undefined;
function getPreview() {
  return hsPreview ??= new ClassificationPreview(catalog, dataset);
}
const path = values.order ?? new URL("examples/customs-workbench.json", root);
const officialLedger =
  "https://raw.githubusercontent.com/veygrit-sys/world-TariffsAI/official-source-watch/monitoring/observations.json";
const bootstrap = new URL("monitoring/observations.json", root);
type Feed = { ledger: ObservationLedger; mode: "local" | "remote" | "bootstrap" };
let cached: Promise<Feed> | null = null;
let refreshAt = 0;
async function loadFeed(): Promise<Feed> {
  if (values.observations)
    return {
      ledger: parseObservationLedger(JSON.parse(await readFile(values.observations, "utf8"))),
      mode: "local",
    };
  try {
    const response = await fetch(officialLedger, { redirect: "error", signal: AbortSignal.timeout(7000) });
    if (!response.ok) throw new Error("OBSERVATIONS_UNAVAILABLE");
    const ledger = parseObservationLedger(await response.json());
    return { ledger, mode: "remote" };
  } catch {
    return { ledger: parseObservationLedger(JSON.parse(await readFile(bootstrap, "utf8"))), mode: "bootstrap" };
  }
}
async function observations() {
  if (values.observations) return loadFeed();
  if (!cached || Date.now() >= refreshAt) {
    refreshAt = Date.now() + 60_000;
    cached = loadFeed();
  }
  return cached;
}
const page = (await readFile(new URL("integrations/workbench/index.html", root), "utf8")).replace(
  "</body>",
  '<script src="/live.js"></script></body>',
).replace('<button class="top-link"', '<a class="top-link" href="/operations">通関業務</a><a class="top-link" href="/products">HS全品目</a><a class="top-link" href="/hs">HS照合</a><button class="top-link"');
const script = await readFile(new URL("integrations/workbench/live.js", root));
const server = createServer(async (req, res) => {
  const authority = new Set(["127.0.0.1:" + port, "localhost:" + port]);
  const origin = "http://" + req.headers.host;
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader(
    "content-security-policy",
    "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  if (!authority.has(req.headers.host ?? "") || (req.headers.origin && req.headers.origin !== origin)) {
    res.writeHead(403).end();
    return;
  }
  let requestUrl: URL;
  try {
    requestUrl = new URL(req.url ?? "/", origin);
  } catch {
    res.writeHead(400).end();
    return;
  }
  const { pathname, searchParams } = requestUrl;
  const now = new Date();
  const readOrder = async () => {
    const route = selectedRoute(searchParams);
    return route ? geographicSample(route, now) : JSON.parse(await readFile(path, "utf8")) as WorkbenchOrder;
  };
  const json = (status: number, obj: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(obj));
  };
  try {
    if (req.method === "GET" && (pathname === "/products" || pathname === "/products.js")) {
      const js = pathname === "/products.js";
      const file = new URL(js ? "integrations/workbench/products.js" : "integrations/workbench/products.html", root);
      res.writeHead(200, { "content-type": js ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8" })
        .end(await readFile(file));
      return;
    }
    if (req.method === "GET" && pathname === "/api/hs-products") {
      json(200, searchHsProducts(searchParams));
      return;
    }
    if (req.method === "GET" && (pathname === "/hs" || pathname === "/hs.js")) {
      const js = pathname === "/hs.js";
      const file = new URL(js ? "integrations/workbench/hs.js" : "integrations/workbench/hs.html", root);
      res.writeHead(200, { "content-type": js ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8" })
        .end(await readFile(file));
      return;
    }
    if (req.method === "GET" && pathname === "/api/hs-options") {
      const coverage = getPreview().coverage(now);
      const destinations = [...dataset.countries, ...dataset.supplementalRegions]
        .filter(r => r.inScope && !["KP", "AQ"].includes(r.code))
        .map(r => ({ country: r.code, nameJa: r.nameJa,
          editions: [...new Set(catalog.rules.filter(rule => rule.country === r.code).map(rule => rule.hsEdition))].sort(),
        })).sort((a, b) => a.nameJa.localeCompare(b.nameJa, "ja"));
      json(200, { date: coverage.date, destinations, coverage });
      return;
    }
    if (req.method === "GET" && pathname === "/api/hs-coverage") {
      if (searchParams.size !== 1 || !searchParams.has("country")) {
        json(400, { error: "COUNTRY_REQUIRED" }); return;
      }
      json(200, getPreview().coverage(now, searchParams.get("country")!));
      return;
    }
    if (req.method === "GET" && (pathname === "/operations" || pathname === "/operations.js")) {
      const js = pathname.endsWith(".js");
      const file = new URL(js ? "integrations/workbench/operations.js" : "integrations/workbench/operations.html", root);
      res.writeHead(200, {"content-type": js ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8"}).end(await readFile(file));
      return;
    }
    if (req.method === "POST" && pathname === "/api/operations/import") {
      if (!operationsScope.length || req.headers.origin !== origin || req.headers["content-type"]?.split(";")[0] !== "application/json") {
        json(403, { error: "LOCAL_OPERATIONS_WORKSPACE_REQUIRED" }); return;
      }
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        const bytes = Buffer.from(part);
        size += bytes.length;
        if (size > 1024 * 1024) { json(413, {error:"MANIFEST_TOO_LARGE"}); return; }
        parts.push(bytes);
      }
      const result = await executeWithInput(Buffer.concat(parts));
      json(200, JSON.parse(result));
      return;
    }
    if (req.method === "GET" && (pathname === "/api/operations" || pathname === "/api/operations/catalog")) {
      const { stdout } = await execute("python3", ["-m", "operations.preview", ...operationsScope, "--path", pathname, "--query", searchParams.toString()], {
        cwd: fileURLToPath(root), timeout: 30000, maxBuffer: 16 * 1024 * 1024,
      });
      json(200, JSON.parse(stdout));
      return;
    }
    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
      return;
    }
    if (req.method === "GET" && pathname === "/live.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(script);
      return;
    }
    if (req.method === "GET" && pathname === "/api/us-published-rate") {
      const query = searchParams.get("code") ?? "";
      const feed = await observations();
      if (feed.mode === "bootstrap") {
        json(503, { error: "CURRENT_US_PUBLICATION_REQUIRED" });
        return;
      }
      try {
        json(200, await lookupUsPublication(query, feed.ledger));
      } catch (error) {
        const invalid = error instanceof Error && error.message === "INVALID_US_TARIFF_CODE";
        json(invalid ? 400 : 503, {
          error: invalid ? "INVALID_US_TARIFF_CODE" : "CURRENT_US_PUBLICATION_UNAVAILABLE",
        });
      }
      return;
    }
    if (req.method === "GET" && pathname === "/api/destinations") {
      const feed = await observations();
      json(200, { countries: workbenchCountries(dataset, feed.ledger, now) });
      return;
    }
    if (req.method === "GET" && pathname === "/api/review") {
      const [order, feed] = await Promise.all([
        readOrder(),
        observations(),
      ]);
      // The bundled observation is an offline reference. A failed online refresh cannot approve a displayed quote.
      const effective = feed.mode === "bootstrap" ? { ...order, sourceReviews: {} } : order;
      const country = order.quote.plan.shipment.destinationCountry;
      json(200, {
        ...prepareWorkbench(
          effective,
          dataset,
          tariffs,
          catalog,
          loadClassificationEvents(process.env, now),
          feed.ledger,
          now,
        ),
        observationFeed: feed.mode,
        sampleOrder: !values.order || searchParams.has("destination"),
        hsEdition: order.classification.context.hsEdition,
        destinationEvidence: { ...destinationPublications(country), procedures: regionalCustomsProfile(dataset, country)?.guidance ?? [] },
      });
      return;
    }
    if (req.method === "POST" && (pathname === "/api/classification-preview" || pathname === "/api/hs-preview" || pathname === "/api/ask")) {
      if (req.headers.origin !== origin || req.headers["content-type"]?.split(";")[0] !== "application/json") {
        json(403, { error: "SAME_ORIGIN_JSON_REQUIRED" });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > (pathname === "/api/ask" ? 4096 : 32768)) {
          json(413, { error: "TOO_LARGE" });
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (pathname === "/api/hs-preview") {
        json(200, getPreview().propose(input, now));
        return;
      }
      const order = await readOrder();
      if (pathname === "/api/ask") {
        if (typeof input?.question !== "string" || !input.question.trim() || input.question.length > 600) {
          json(422, { error: "INVALID_QUESTION" });
          return;
        }
        const { originCountry, destinationCountry, importDate } = order.quote.plan.shipment;
        const answer = await ask(
          { question: input.question, originCountry, destinationCountry, importDate, locale: "ja" },
          dataset,
          selector,
          new Date(),
          tariffs,
        );
        json(200, {
          summary: answer.summary,
          engine: answer.engine,
          evidence: answer.evidence.map((e) => ({
            title: e.title,
            current: e.verification === "primary_rechecked" && !e.expired,
            text: e.verification === "primary_rechecked" && !e.expired ? e.text : null,
            sources: answer.sources
              .filter((s) => e.sourceIds.includes(s.id))
              .map((s) => ({ title: s.title, url: s.url, reviewBy: s.reviewBy })),
          })),
          numericQuote: null,
        });
        return;
      }
      try {
        json(200, previewWorkbenchClassification(order, input, catalog, dataset));
      } catch (error) {
        if (error instanceof Error && error.message === "ORDER_LINE_REQUIRED")
          json(404, { error: error.message });
        else json(422, { error: "INVALID_PRODUCT_SPECIFICATION" });
      }
      return;
    }
    json(404, { error: "NOT_FOUND" });
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_WORKBENCH_ROUTE") json(400, { error: error.message });
    else json(422, { error: "ORDER_OR_EVIDENCE_UNAVAILABLE" });
  }
});
server.headersTimeout = 10_000;
server.requestTimeout = 20_000;
server.listen(port, "127.0.0.1", () => console.log("Veygrit Customs AI  http://127.0.0.1:" + port));
