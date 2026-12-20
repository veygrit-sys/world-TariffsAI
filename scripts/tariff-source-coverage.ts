import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { antarcticEvidenceCountry } from "../src/tariff-source-registry.ts";

export { listOfficialTariffReferences } from "../src/tariff-source-directory.ts";
import {
  geographicCountries, acquisitionScopeCountries, publicationCoverage, sourceCoverageForCountry,
} from "../src/tariff-source-directory.ts";

const wcoMembers = new Set((JSON.parse(readFileSync(new URL("../data/wco-members.json", import.meta.url), "utf8")) as
  { members: { memberId: string }[] })
  .members.map(({ memberId }) => memberId));
async function datedCoverage(date: string) {
  const [{ loadDataset }, { loadTariffCatalog }, { coverageLedger }, { requireCoverageDate }] = await Promise.all([
    import("../src/dataset.ts"),
    import("../src/tariffs.ts"),
    import("../src/coverage-ledger.ts"),
    import("../src/wco.ts"),
  ]);
  requireCoverageDate(date);
  const dataset = loadDataset();
  const destinations = coverageLedger(dataset, loadTariffCatalog(dataset), date).destinations
    .filter(({ destinationCountry }) => acquisitionScopeCountries.has(destinationCountry))
    .map((destination) => {
      const standard = destination.referencesOnDate.filter(({ role, zone }) => role === "tariff" && zone === "standard");
      return [destination.destinationCountry, {
        status: destination.standardTariffStatus,
        generalDutyPolicies: destination.generalDutyPolicies,
        nationalScheduleIds: standard.filter(({ scope }) => scope === "national_schedule").map(({ snapshotId }) => snapshotId),
        publishedBaselineIds: standard.filter(({ scope }) => scope === "published_baseline").map(({ snapshotId }) => snapshotId),
        compiledReferenceIds: standard.filter(({ scope }) => scope === "compiled_reference").map(({ snapshotId }) => snapshotId),
      }] as const;
    });
  const counts = destinations.map(([, result]) => result);
  return {
    byCountry: new Map(destinations),
    totals: {
      standardTariffReferenceDestinations: counts.filter(({ status }) => status === "tariff_reference_on_date").length,
      publishedTariffDestinations: counts.filter(({ nationalScheduleIds, publishedBaselineIds }) => nationalScheduleIds.length || publishedBaselineIds.length).length,
      generalZeroDutyPolicyDestinations: counts.filter(({ generalDutyPolicies }) =>
        generalDutyPolicies.some(({ treatment }) => treatment === "general_zero")).length,
      nationalScheduleDestinations: counts.filter(({ nationalScheduleIds }) => nationalScheduleIds.length).length,
      publishedBaselineDestinations: counts.filter(({ publishedBaselineIds }) => publishedBaselineIds.length).length,
      compiledReferenceOnlyDestinations: counts.filter(({ nationalScheduleIds, publishedBaselineIds, compiledReferenceIds }) =>
        !nationalScheduleIds.length && !publishedBaselineIds.length && compiledReferenceIds.length).length,
    },
  };
}

// npm run tariff:source-coverage -- --world-profiles snapshot.json [--country JP]
// Read-only research context. No tariff, acquisition scope or approval is inferred here.
function record(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw new Error("INVALID_WORLD_PROFILE");
  return input as Record<string, unknown>;
}

function metric(item: unknown) {
  if (item === undefined) return null;
  const { value, year, source } = record(item);
  if (typeof value !== "number" || !Number.isFinite(value) || typeof year !== "number"
    || !Number.isInteger(year) || typeof source !== "string" || !source)
    throw new Error("INVALID_WORLD_PROFILE_METRIC");
  return { value, year, source };
}

function profileSnapshot(path: string) {
  const raw = readFileSync(path);
  const snapshot = record(JSON.parse(raw.toString("utf8")));
  const profiles = record(snapshot.profiles);
  const codes = new Set([...geographicCountries, antarcticEvidenceCountry]);
  if (snapshot.schema !== "world-profiles/v1" || Object.keys(profiles).length !== codes.size)
    throw new Error("INVALID_WORLD_PROFILE_SCOPE");
  const seen = new Set<string>();
  const contexts = new Map([...codes].map((cc) => {
    const { iso3, fields, links } = record(profiles[cc]);
    const facts = record(fields);
    if (typeof iso3 !== "string" || !/^[A-Z]{3}$/.test(iso3) || seen.has(iso3)
      || record(facts.iso_alpha3).value !== iso3)
      throw new Error("INVALID_WORLD_PROFILE_IDENTITY:" + cc);
    seen.add(iso3);
    const tariffs = record(links).tariffs;
    const monitored = acquisitionScopeCountries.has(cc);
    if (tariffs !== undefined && record(tariffs).monitored !== monitored)
      throw new Error("WORLD_PROFILE_SCOPE_DRIFT:" + cc);
    return [cc, {
      iso3, monitored,
      tradePctGdp: metric(facts.trade_pct_gdp),
      portContainerTrafficTeu: metric(facts.port_container_traffic_teu),
    }] as const;
  }));
  return { contexts, sha256: createHash("sha256").update(raw).digest("hex") };
}

export async function tariffSourceCoverage(options: { country?: string; date?: string; worldProfiles?: string } = {}) {
  const snapshot = options.worldProfiles === undefined ? null : profileSnapshot(options.worldProfiles);
  if (options.country !== undefined && options.country !== antarcticEvidenceCountry && !geographicCountries.has(options.country)) throw new Error("UNSUPPORTED_ACQUISITION_COUNTRY");
  const destinations = [...geographicCountries].sort().map(sourceCoverageForCountry);
  const selected = options.country === antarcticEvidenceCountry ? [sourceCoverageForCountry(antarcticEvidenceCountry)]
    : destinations.filter(({ country }) => !options.country || country === options.country);
  const dated = options.date === undefined ? null : await datedCoverage(options.date);
  const automatic = destinations.filter(({ hasDiscoveryAdapter, directDownloads }) => hasDiscoveryAdapter || directDownloads.length);
  const baseSchedules = automatic.filter(row => publicationCoverage(row) === "base_schedule");
  const partialSchedules = automatic.filter(row => publicationCoverage(row) === "partial_schedule");
  const notices = automatic.filter(row => publicationCoverage(row) === "policy_only");
  const wcoDestinations = destinations.filter(({ country }) => wcoMembers.has(country));
  return {
    schemaVersion: 1,
    ...(snapshot && { worldProfilesSha256: snapshot.sha256 }),
    selectedCountry: options.country ?? null,
    referenceDate: options.date ?? null,
    tariffEffectiveDateVerifiedByAcquisition: false,
    totals: {
      destinations: destinations.length,
      acquisitionScopeDestinations: acquisitionScopeCountries.size,
      excludedDestinations: destinations.length - acquisitionScopeCountries.size,
      automaticAcquisitionDestinations: automatic.length,
      baseScheduleAcquisitionDestinations: baseSchedules.length,
      partialScheduleAcquisitionDestinations: partialSchedules.length,
      policyDocumentOnlyAcquisitionDestinations: notices.length,
      referenceDocumentOnlyAcquisitionDestinations: automatic.length - baseSchedules.length - partialSchedules.length - notices.length,
      discoveryDestinations: destinations.filter(({ hasDiscoveryAdapter }) => hasDiscoveryAdapter).length,
      directDownloadDestinations: destinations.filter(({ directDownloads }) => directDownloads.length).length,
      officialScheduleLookupOnlyDestinations: destinations.filter(({ status }) => status === "official_schedule_lookup").length,
      otherOfficialReferenceOnlyDestinations: destinations.filter(({ status }) => status === "other_official_reference").length,
      destinationsWithDocumentedCustomsScope: destinations.filter(({ customsScope }) => customsScope !== undefined).length,
      destinationsWithTariffSourceOrCustomsScope: destinations.filter(({ status, customsScope }) =>
        status !== "excluded" && (status === "automatic_discovery" || status === "direct_download" ||
          status === "official_schedule_lookup" || customsScope !== undefined)).length,
      withoutSpecificReferenceDestinations: destinations.filter(({ status }) => status === "no_specific_reference").length,
    },
    wcoMemberTotals: {
      members: wcoMembers.size,
      membersWithAutomaticAcquisition: automatic.filter(({ country }) => wcoMembers.has(country)).length,
      membersWithOfficialScheduleLookupOnly: wcoDestinations.filter(({ status }) => status === "official_schedule_lookup").length,
      membersWithOtherOfficialReferenceOnly: wcoDestinations.filter(({ status }) => status === "other_official_reference").length,
    },
    bundledTariffTotalsOnDate: dated?.totals ?? null,
    destinations: selected.map((destination) => ({
      ...destination,
      ...(snapshot && { profileContext: snapshot.contexts.get(destination.country) }),
      bundledTariffsOnDate: dated?.byCountry.get(destination.country) ?? null,
    })),
  };
}

async function main() {
  const { values } = parseArgs({ options: { country: { type: "string" }, date: { type: "string" }, "world-profiles": { type: "string" } }, strict: true });
  if (values.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.date)) throw new Error("INVALID_DATE");
  const report = await tariffSourceCoverage({
    ...(values.country !== undefined ? { country: values.country.trim().toUpperCase() } : {}),
    ...(values["world-profiles"] !== undefined ? { worldProfiles: values["world-profiles"] } : {}),
    ...(values.date !== undefined ? { date: values.date } : {}),
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "TARIFF_SOURCE_COVERAGE_FAILED");
    process.exitCode = 1;
  });
