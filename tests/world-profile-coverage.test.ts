import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tariffSourceCoverage } from "../scripts/tariff-source-coverage.ts";
import { acquisitionScopeCountries, geographicCountries } from "../src/tariff-source-directory.ts";

test("profile references keep existing tariff scope and flag stale monitoring links", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "profile-coverage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worldProfiles = join(dir, "snapshot.json");
  const profiles = Object.fromEntries([...geographicCountries, "AQ"].map((cc) => {
    const iso3 = cc + "Z"; // synthetic, unique
    return [cc, {
      iso3,
      fields: {
        iso_alpha3: { value: iso3 },
        ...(cc === "JP" && { trade_pct_gdp: { value: 0, year: 2025, source: "fixture" } }),
      },
      links: { tariffs: { monitored: acquisitionScopeCountries.has(cc) } },
    }] as const;
  }));
  const save = () => writeFileSync(worldProfiles, JSON.stringify({ schema: "world-profiles/v1", profiles }));
  save();
  const before = await tariffSourceCoverage();
  const after = await tariffSourceCoverage({ worldProfiles });
  const { worldProfilesSha256, destinations, ...summary } = after;
  assert.match(worldProfilesSha256!, /^[0-9a-f]{64}$/);
  assert.deepEqual({
    ...summary,
    destinations: destinations.map(({ profileContext, ...original }) => original),
  }, before);
  assert.equal(destinations.find(r => r.country === "JP")?.profileContext?.tradePctGdp?.value, 0);
  for (const country of ["AQ", "KP"]) {
    const report = await tariffSourceCoverage({ country, worldProfiles });
    assert.equal(report.destinations[0]?.profileContext?.monitored, false);
    assert.equal(report.destinations[0]?.profileContext?.tradePctGdp, null);
  }
  profiles.KP = { ...profiles.KP!, links: { tariffs: { monitored: true } } };
  save();
  await assert.rejects(tariffSourceCoverage({ country: "JP", worldProfiles }), /SCOPE_DRIFT:KP/);
  delete profiles.KP;
  save();
  await assert.rejects(tariffSourceCoverage({ worldProfiles }), /INVALID_WORLD_PROFILE_SCOPE/);
});
