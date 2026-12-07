import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { sourceReadiness, type ObservationLedger, type ObservedAsset } from "../src/source-observations.ts";
import { usScheduleUrl } from "./acquire-tariff-sources.ts";

const maxBytes = 32 * 1024 * 1024;

interface PublishedLine {
  code: string;
  description: string;
  general: string | null;
  special: string | null;
  other: string | null;
  units: string[];
  hasNotes: boolean;
}

export function parsePublishedSchedule(bytes: Buffer, sha256: string): PublishedLine[] {
  if (bytes.length > maxBytes || createHash("sha256").update(bytes).digest("hex") !== sha256)
    throw new Error("US_SCHEDULE_CHECKSUM_MISMATCH");
  const input: unknown = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(input)) throw new Error("INVALID_US_SCHEDULE");
  const lines: PublishedLine[] = [];
  for (const row of input) {
    if (typeof row?.htsno !== "string") throw new Error("INVALID_US_SCHEDULE_LINE");
    const code = row.htsno.replaceAll(".", "");
    if (!/^\d{4}(?:\d{2}){0,3}$/.test(code)) continue;
    for (const key of ["description", "general", "special", "other"]) {
      if (typeof row[key] !== "string") throw new Error("INVALID_US_SCHEDULE_COLUMN");
    }
    lines.push({
      code,
      description: row.description,
      general: row.general.trim() || null,
      special: row.special.trim() || null,
      other: row.other.trim() || null,
      units: Array.isArray(row.units) ? row.units.filter((u: unknown) => typeof u === "string") : [],
      hasNotes: Boolean(
        row.footnotes?.length ||
          row.additionalDuties?.length ||
          row.addiitionalDuties?.length ||
          row.quotaQuantity?.length,
      ),
    });
  }
  if (!lines.length) throw new Error("EMPTY_US_SCHEDULE");
  return lines;
}

async function loadOriginal(asset: ObservedAsset, directory?: string) {
  const url = usScheduleUrl(asset.url);
  if (!/^[a-f0-9]{64}$/.test(asset.sha256)) throw new Error("INVALID_US_SCHEDULE_DIGEST");
  if (directory) return readFile(resolve(directory, asset.sha256));
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20000) });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes)
    throw new Error("US_SCHEDULE_UNAVAILABLE");
  const reader = response.body.getReader(),
    chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("US_SCHEDULE_TOO_LARGE");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks);
}

/** A compact in-memory index of the exact publication whose digest the watcher observed. */
export function publishedScheduleLookup(originals?: string) {
  let cached: { hash: string; rows: Promise<PublishedLine[]> } | undefined;
  return async (query: string, ledger: ObservationLedger, now = new Date()) => {
    if (!/^(?:\d{6}|\d{8}|\d{10}|\d{4}\.\d{2}(?:\.\d{2}){0,2})$/.test(query))
      throw new Error("INVALID_US_TARIFF_CODE");
    const code = query.replaceAll(".", "");
    const observation = ledger.countries.US;
    const status = sourceReadiness(ledger, "US", undefined, now);
    const asset = observation?.documents.find((d) => d.kind === "base_schedule");
    if (status.status !== "review_required" || !asset) throw new Error("CURRENT_US_PUBLICATION_REQUIRED");
    usScheduleUrl(asset.url);
    if (cached?.hash !== asset.sha256) {
      const rows = loadOriginal(asset, originals).then((bytes) => parsePublishedSchedule(bytes, asset.sha256));
      cached = { hash: asset.sha256, rows };
      rows.catch(() => {
        if (cached?.rows === rows) cached = undefined;
      });
    }
    const matches = (await cached.rows).filter((row) => row.code.startsWith(code));
    return {
      code,
      edition: observation!.edition,
      observedAt: status.observedAt,
      sourceUrl: asset.url,
      sha256: asset.sha256,
      matches: matches.length,
      lines: matches.slice(0, 100),
      applicableRate: null,
    };
  };
}
