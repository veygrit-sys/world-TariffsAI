import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { loadDataset } from "../src/dataset.ts";
import { loadOperationalTariffCatalog } from "../src/tariffs.ts";
import { loadClassificationCatalog } from "../src/classification-catalog.ts";
import { loadClassificationEvents } from "../src/classification-store.ts";
import { routeClassificationBatch } from "../src/classification-routing.ts";
import { prepareWorkbench, type WorkbenchOrder } from "../src/workbench.ts";
import { parseObservationLedger, type ObservationLedger } from "../src/source-observations.ts";
import { publishedScheduleLookup } from "./us-published-schedule.ts";
import { ask } from "../src/assistant.ts";
import { configuredEvidenceSelector } from "../src/ollama.ts";

const root = new URL("../", import.meta.url);
const { values } = parseArgs({
  options: {
    order: { type: "string" },
    observations: { type: "string" },
    originals: { type: "string" },
    port: { type: "string", default: "3018" },
  },
});
const lookupUsPublication = publishedScheduleLookup(values.originals);
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("INVALID_PORT");
const dataset = loadDataset();
const selector = configuredEvidenceSelector();
const catalog = loadClassificationCatalog(process.env, dataset);
const tariffs = loadOperationalTariffCatalog(dataset);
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
);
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
  const pathname = req.url;
  const json = (status: number, obj: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(obj));
  };
  try {
    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
      return;
    }
    if (req.method === "GET" && pathname === "/live.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(script);
      return;
    }
    if (req.method === "GET" && pathname?.startsWith("/api/us-published-rate?")) {
      const query = new URL(pathname, origin).searchParams.get("code") ?? "";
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
    if (req.method === "GET" && pathname === "/api/review") {
      const [order, feed] = await Promise.all([
        readFile(path, "utf8").then((s) => JSON.parse(s) as WorkbenchOrder),
        observations(),
      ]);
      // The bundled observation is an offline reference. A failed online refresh cannot approve a displayed quote.
      const effective = feed.mode === "bootstrap" ? { ...order, sourceReviews: {} } : order;
      const now = new Date();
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
        sampleOrder: !values.order,
      });
      return;
    }
    if (req.method === "POST" && (pathname === "/api/classification-preview" || pathname === "/api/ask")) {
      if (req.headers.origin !== origin || req.headers["content-type"]?.split(";")[0] !== "application/json") {
        json(403, { error: "SAME_ORIGIN_JSON_REQUIRED" });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4096) {
          json(413, { error: "TOO_LARGE" });
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const order: WorkbenchOrder = JSON.parse(await readFile(path, "utf8"));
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
      if (
        !input ||
        typeof input.sku !== "string" ||
        typeof input.attribute !== "string" ||
        !/^[a-z][a-z0-9_]{0,48}$/.test(input.attribute) ||
        ["constructor", "prototype"].includes(input.attribute) ||
        typeof input.value !== "string" ||
        !input.value.trim() ||
        input.value.length > 100
      ) {
        json(422, { error: "INVALID_ATTRIBUTE" });
        return;
      }
      const cls = order.classification;
      const product = cls.bindings.find(
        (b) => b.product.sku === input.sku && b.product.merchantId === cls.authenticatedMerchantId,
      )?.product;
      if (!product) {
        json(404, { error: "UNKNOWN_SKU" });
        return;
      }
      // Counterfactual specification: never transfer a previous approval or change the stored order.
      const result = routeClassificationBatch(
        {
          context: cls.context,
          products: [
            { ...product, attributes: { ...product.attributes, [input.attribute]: input.value.trim() } },
          ],
        },
        catalog,
        [],
        dataset,
        new Date(),
      ).results[0]!;
      json(200, {
        sku: result.sku,
        status: result.status,
        hs6: result.selectedCandidate?.hs6 ?? null,
        questions: result.questions.map((q) => q.question),
        reasons: result.decisionReasons,
        confirmed: false,
      });
      return;
    }
    json(404, { error: "NOT_FOUND" });
  } catch {
    json(422, { error: "ORDER_OR_EVIDENCE_UNAVAILABLE" });
  }
});
server.headersTimeout = 10_000;
server.requestTimeout = 20_000;
server.listen(port, "127.0.0.1", () => console.log("Veygrit Customs AI  http://127.0.0.1:" + port));
