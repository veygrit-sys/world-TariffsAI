import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dataDirectory } from "./dataset.ts";
import { InputError } from "./schema.ts";

export interface HsProduct {
  hs6: string;
  heading: string;
  pathJa: string[];
  pathEn: string[];
  aliases: string[];
  countries: string[];
  sourceUrl: string;
}
type Part = { labels: string[]; rows: [string, number[], number[], string[]][] };
type Chapter = { chapter: string; nameJa: string; count: number };
type Entry = { item: HsProduct; names: string[]; leaf: string[]; fields: string[] };
const bad = (field: string): never => {
  throw new InputError([{ path: "/query/" + field, code: "INVALID_HS_PRODUCT_QUERY" }]);
};
const fold = (s: string) => s.normalize("NFKC").toLowerCase()
  .replace(/[ぁ-ゖ]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 96))
  .replace(/[‐‑–—−-]/g, " ").replace(/\s+/gu, " ").trim();

function indexProducts() {
  const { files } = JSON.parse(readFileSync(new URL("integrity-manifest.json", dataDirectory), "utf8"));
  function load<T>(name: string): T {
    const key = "hs2022/" + name + ".json";
    const raw = readFileSync(new URL(key, dataDirectory));
    if (createHash("sha256").update(raw).digest("hex") !== files[key]) throw new Error("HS_PRODUCT_DIGEST_MISMATCH");
    return JSON.parse(raw.toString("utf8"));
  }
  const chapters = load<Record<string, string>>("chapters");
  const aliases = load<Record<string, string[]>>("aliases");
  const sources = load<{ documents: { url: string }[]; edition: string; observedOn: string }>("sources");
  const items = new Map<string, Entry>();
  const names = new Map<string, HsProduct[]>();
  const sections = new Map<string, Chapter>();
  for (const name of ["01-24", "25-49", "50-79", "80-97"]) {
    const { labels, rows } = load<Part>(name);
    const expand = (ids: number[]) => ids.map(i => labels[i]!);
    for (const [hs6, ja, en, countries] of rows) {
      const chapter = hs6.slice(0, 2);
      const section = sections.get(chapter) ?? { chapter, nameJa: chapters[chapter]!, count: 0 };
      const pathJa = expand(ja), pathEn = expand(en);
      const tags = aliases[hs6] ?? [];
      if (!/^[0-9]{6}$/.test(hs6) || items.has(hs6) || !section.nameJa || !ja.length || !en.length ||
          ![...pathJa, ...pathEn, ...tags].every(s => typeof s === "string" && s.trim().length > 0) ||
          countries.join() !== (hs6 === "271600" ? "US,GB" : "JP,US,GB"))
        throw new Error("INVALID_HS_PRODUCT:" + hs6);
      section.count++;
      sections.set(chapter, section);
      const item: HsProduct = { hs6, heading: hs6.slice(0, 4), pathJa, pathEn, countries, aliases: tags,
        sourceUrl: countries.includes("JP") ? "https://www.customs.go.jp/tariff/2026_10_31/data/j_" + chapter + ".htm"
          : "https://hts.usitc.gov/search?query=2716.00" };
      const leaf = [pathJa.at(-1)!, pathEn.at(-1)!].map(fold);
      const fields = [...pathJa, ...pathEn, ...tags].map(fold);
      items.set(hs6, { item, leaf, fields, names: tags.map(fold) });
      for (const term of new Set([hs6, ...tags.map(fold), ...leaf])) {
        if (!term || /^(?:other|parts|その他.*|部分品|[0-9]{1,5})$/.test(term)) continue;
        const group = names.get(term) ?? [];
        group.push(item);
        names.set(term, group);
      }
    }
  }
  if (items.size !== 5612 || sections.size !== 96 || sources.edition !== "HS2022" ||
      sources.documents.length !== 99 || sources.observedOn !== "2026-12-21" ||
      Object.keys(aliases).some(code => !items.has(code))) throw new Error("INVALID_HS_PRODUCT_INDEX");
  return { items, names, chapters: [...sections.values()], sources };
}
let cached: ReturnType<typeof indexProducts> | undefined;
function catalog() { return cached ??= indexProducts(); }

function matches(field: string, word: string) {
  if (!/^[a-z]+$/.test(word)) return field.includes(word);
  let pos = field.indexOf(word);
  while (pos !== -1) {
    if (!/[a-z]/.test(field[pos - 1] ?? "") && !/[a-z]/.test(field[pos + word.length] ?? "")) return true;
    pos = field.indexOf(word, pos + 1);
  }
  return false;
}

/** Exact names for guided review. Free-text search results never grant a classification. */
export function namedProducts(description: string, country: string) {
  const q = fold(description);
  const term = /^[0-9]{4}\.\d{2}$/.test(q) ? q.replace(".", "") : q;
  const rows = catalog().names.get(term) ?? [];
  return structuredClone(rows.filter(r => r.countries.includes(country)));
}

export function searchHsProducts(params: URLSearchParams) {
  for (const key of params.keys()) {
    if (!["q", "chapter", "limit", "offset"].includes(key) || params.getAll(key).length > 1) bad("parameters");
  }
  function integer(key: string, fallback: number, min: number, max: number) {
    const raw = params.get(key);
    if (raw === null) return fallback;
    if (!/^(0|[1-9][0-9]{0,4})$/.test(raw) || Number(raw) < min || Number(raw) > max) bad(key);
    return Number(raw);
  }
  const limit = integer("limit", 20, 1, 100), offset = integer("offset", 0, 0, 5612);
  const raw = params.get("q") ?? "", chapter = params.get("chapter");
  if (raw.length > 100 || /[\u0000-\u001f\u007f]/.test(raw)) bad("q");
  const { items, chapters, sources } = catalog();
  if (chapter !== null && !chapters.some(c => c.chapter === chapter)) bad("chapter");
  const q = fold(raw);
  const numeric = /^[\d. ]+$/.test(q);
  const prefix = numeric ? q.replace(/[. ]/g, "") : "";
  if (numeric && !/^(?:\d{2}|\d{4}|\d{6}|\d{2}[. ]\d{2}|\d{4}[. ]\d{2}|\d{2}[. ]\d{2}[. ]\d{2})$/.test(q)) bad("q");
  const words = q.split(" ");
  const buckets: HsProduct[][] = [[], [], [], []];
  const exact = prefix.length === 6 ? items.get(prefix) : undefined;
  const list = prefix.length === 6 ? (exact ? [exact] : []) : items.values();
  for (const { item, fields, names, leaf } of list) {
    if ((chapter && !item.hs6.startsWith(chapter)) || (prefix && !item.hs6.startsWith(prefix))) continue;
    let rank = 0;
    if (q && !numeric) {
      if (names.includes(q) || leaf.includes(q)) rank = 0;
      else if (names.some(s => matches(s, q)) || leaf.some(s => matches(s, q))) rank = 1;
      else if (fields.some(s => matches(s, q))) rank = 2;
      else if (words.every(w => fields.some(s => matches(s, w)))) rank = 3;
      else continue;
    }
    buckets[rank]!.push(item);
  }
  const selected = buckets.flat();
  return { edition: "HS2022" as const, observedOn: sources.observedOn, catalogSize: items.size,
    total: selected.length, offset, limit, chapters: structuredClone(chapters),
    items: structuredClone(selected.slice(offset, offset + limit)), classificationConfirmed: false as const,
    approvalGranted: false as const, shippingAuthorized: false as const, declarationAuthorized: false as const };
}
