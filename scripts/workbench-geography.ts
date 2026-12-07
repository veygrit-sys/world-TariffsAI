import { readFileSync, readdirSync } from "node:fs";
import { EU_COUNTRIES } from "../src/engine.ts";
import { todayJst } from "../src/dataset.ts";
import { acquisitionScopeCountries, sourceCoverageForCountry } from "../src/tariff-source-directory.ts";
import { acquisitionCountries } from "../src/tariff-source-registry.ts";
import { sourceReadiness, type ObservationLedger } from "../src/source-observations.ts";
import type { ClassificationContext, ClassificationProduct } from "../src/classification-types.ts";
import type { Dataset } from "../src/types.ts";
import type { WorkbenchOrder } from "../src/workbench.ts";

const examples = new URL("../examples/", import.meta.url);
function readExample<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, examples), "utf8")) as T;
}
const sample = readExample<WorkbenchOrder>("customs-workbench.json");
type ProductExample = { context: ClassificationContext; product: ClassificationProduct };
const productFiles = new Map<string, string>();
for (const name of readdirSync(examples).sort()) {
  const match = /^classification-([a-z]{2})(?:-\d+)?\.json$/.exec(name);
  if (match && !productFiles.has(match[1]!.toUpperCase())) productFiles.set(match[1]!.toUpperCase(), name);
}
// A shared sample product has the same physical attributes. The classification engine still uses the selected destination.
const europeanProduct = "classification-eu-de.json";
for (const country of EU_COUNTRIES) if (!productFiles.has(country)) productFiles.set(country, europeanProduct);
const monitored = new Set(acquisitionCountries);

export function workbenchCountries(data: Dataset, ledger: ObservationLedger, now: Date) {
  return [...data.countries, ...data.supplementalRegions]
    .filter(({ code }) => acquisitionScopeCountries.has(code))
    .map(({ code, name, nameJa }) => {
      const observation = sourceReadiness(ledger, code, undefined, now);
      return { code, name, nameJa, monitored: monitored.has(code), status: observation.status };
    }).sort((a, b) => a.nameJa.localeCompare(b.nameJa, "ja"));
}

export function selectedRoute(params: URLSearchParams) {
  if (!params.has("origin") && !params.has("destination")) return null;
  const origin = params.get("origin") ?? "", destination = params.get("destination") ?? "";
  if (params.getAll("origin").length !== 1 || params.getAll("destination").length !== 1 ||
      !acquisitionScopeCountries.has(origin) || !acquisitionScopeCountries.has(destination) || origin === destination)
    throw new Error("INVALID_WORKBENCH_ROUTE");
  return { origin, destination };
}

/** Geographic previews always start from the bundled sample. Operator orders and their approvals stay independent. */
export function geographicSample(route: NonNullable<ReturnType<typeof selectedRoute>>, now: Date): WorkbenchOrder {
  const { origin, destination } = route;
  const order = structuredClone(sample);
  const file = productFiles.get(destination);
  const example = file ? readExample<ProductExample>(file) : undefined;
  if (example && ((example.context.country !== destination && file !== europeanProduct) || example.context.direction !== "import"))
    throw new Error("INVALID_COUNTRY_EXAMPLE");
  const date = todayJst(now);
  order.profile = "worldwide";
  order.quote.orderId = "SAMPLE-" + origin + "-" + destination;
  order.quote.estimateId = order.quote.orderId + "-" + date;
  order.quote.loadingCountry = origin;
  const shipment = order.quote.plan.shipment;
  shipment.originCountry = origin;
  shipment.destinationCountry = destination;
  shipment.importDate = date;
  shipment.veygrit!.orderId = order.quote.orderId;
  order.classification.context = { ...(example?.context ?? sample.classification.context), country: destination, date };
  const binding = order.classification.bindings[0]!;
  if (example) binding.product = { ...example.product, merchantId: order.classification.authenticatedMerchantId };
  binding.itemId = "sample-item";
  const item = shipment.items[0]!;
  item.id = binding.itemId;
  item.originCountry = origin;
  item.productIdentifier = binding.product.sku;
  item.description = binding.product.description;
  return order;
}

export function destinationPublications(country: string) {
  const { directDownloads, references, customsScope } = sourceCoverageForCountry(country);
  const publications = new Map<string, { authority: string; url: string; role: string; note: string }>();
  for (const s of directDownloads) {
    publications.set(s.url, { authority: s.authority, url: s.url, role: s.role ?? "base_schedule", note: s.note });
  }
  for (const s of references) {
    if (!publications.has(s.url)) publications.set(s.url, { authority: s.authority ?? s.title, url: s.url, role: s.classification, note: s.scope ?? s.title });
  }
  return { monitored: monitored.has(country), scope: customsScope?.noteJa ?? null, publications: [...publications.values()] };
}
