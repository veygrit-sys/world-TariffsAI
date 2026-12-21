import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dataDirectory } from "./dataset.ts";
import { InputError } from "./schema.ts";

type Market = "JP" | "US" | "GB";
export interface HsProduct {
  publication?: { market: Market; numbers: string[]; url: string };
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

// Join typographical gaps only next to CJK letters. Keep Latin words, digits and units separate.
function nameKey(q: string) {
  return q.replace(/(?<=[\p{Script=Han}\p{Script=Katakana}ー]) | (?=[\p{Script=Han}\p{Script=Katakana}ー])/gu, "");
}

// Only accept complete, unambiguous descriptions. Never infer a mix ratio or
// individual pack weight from gross, total or unspecified shipment weights.
function qualifiedCode(key: string, raw: string): string | undefined {
  if (/[-‐‑–—−]\s*\d/u.test(raw.normalize("NFKC"))) return;
  const shirt = /^(?:綿|コットン|ポリエステル)100%(?:ノ)?(?:半袖|長袖)?tシャツ$/.exec(key)
    ?? /^100% (?:cotton|polyester) (?:short sleeve |long sleeve )?t ?shirt$/.exec(key);
  if (shirt) return /ポリエステル|polyester/.test(key) ? "610990" : "610910";
  const tea = /^(緑茶|抹茶|煎茶|紅茶|烏龍茶|ウーロン茶)(?:1包装|一包装|1袋当タリ|1袋入リ)([1-9]\d{0,5}) ?(kg|g)$/.exec(key);
  if (tea) {
    const small = Number(tea[2]) <= (tea[3] === "kg" ? 3 : 3000);
    return /^(?:緑茶|抹茶|煎茶)$/.test(tea[1]!) ? (small ? "090210" : "090220") : (small ? "090230" : "090240");
  }
}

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
      const keys = tags.map(tag => nameKey(fold(tag)));
      if (!tags.length || tags.some((tag, i) => !keys[i] || tag.length > 100 ||
          /^(?:other|parts|その他.*|部分品|[\d. ]+)$/.test(keys[i]!) || /[\x00-\x1f\x7f]/.test(tag)))
        throw new Error("INVALID_HS_PRODUCT_ALIAS:" + hs6);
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
      items.set(hs6, { item, leaf, fields, names: [...new Set([...tags.map(fold), ...keys])] });
      for (const term of new Set([hs6, ...keys, ...leaf.map(nameKey)])) {
        if (!term || /^(?:other|parts|その他.*|部分品|[0-9]{1,5})$/.test(term)) continue;
        const group = names.get(term) ?? [];
        group.push(item);
        names.set(term, group);
      }
    }
  }
  if (items.size !== 5612 || sections.size !== 96 || sources.edition !== "HS2022" ||
      sources.documents.length !== 100 || sources.observedOn !== "2026-12-21" ||
      Object.keys(aliases).some(code => !items.has(code))) throw new Error("INVALID_HS_PRODUCT_INDEX");
  const numbers = new Map<Market, Map<string, string[]>>();
  function published(market: Market) {
    const cached = numbers.get(market);
    if (cached) return cached;
    const byCode = new Map<string, string[]>();
    const pattern = { JP: /^\d{9}$/, US: /^\d{8}(?:\d{2})?$/, GB: /^\d{10}$/ }[market];
    let last = "";
    for (const number of load<string[]>("numbers-" + market)) {
      const prefix = number.slice(0, 6);
      if (!pattern.test(number) || number <= last || !items.get(prefix)?.item.countries.includes(market))
        throw new Error("INVALID_PUBLICATION_NUMBER:" + market);
      const group = byCode.get(prefix) ?? [];
      group.push(number);
      byCode.set(prefix, group);
      last = number;
    }
    if (byCode.size !== (market === "JP" ? 5611 : 5612)) throw new Error("INCOMPLETE_PUBLICATION:" + market);
    numbers.set(market, byCode);
    return byCode;
  }
  return { items, names, published, chapters: [...sections.values()], sources };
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
  const q = nameKey(fold(description));
  const term = /^(?:\d{4}\.\d{2}|\d{2}\.\d{2}\.\d{2})$/.test(q) ? q.replaceAll(".", "") : qualifiedCode(q, description) ?? q;
  const rows = catalog().names.get(term) ?? [];
  return structuredClone(rows.filter(r => r.countries.includes(country)));
}

// A registered product name limits generic substring matches in the preview only.
// Do not narrow on isolated official labels (e.g. "Other") or a partial query.
export function exactAliasScope(description: string, country: string) {
  if (description.length > 100 || !["JP", "US", "GB"].includes(country)) return;
  const key = nameKey(fold(description));
  const rows = catalog().names.get(key);
  if (!rows?.some(row => row.countries.includes(country) && catalog().items.get(row.hs6)!.names.includes(key))) return;
  return new Set(rows.filter(row => row.countries.includes(country)).map(row => row.hs6));
}

function withNumbers(item: HsProduct, market: Market, numbers: string[]): HsProduct {
  const url = market === "JP" ? item.sourceUrl : market === "US"
    ? "https://hts.usitc.gov/search?query=" + item.heading + "." + item.hs6.slice(4)
    : "https://www.trade-tariff.service.gov.uk/headings/" + item.heading;
  return { ...item, publication: { market, numbers, url } };
}

export function searchHsProducts(params: URLSearchParams) {
  for (const key of params.keys()) {
    if (!["q", "chapter", "limit", "offset", "market"].includes(key) || params.getAll(key).length > 1) bad("parameters");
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
  const market = params.get("market");
  if (market !== null && market !== "JP" && market !== "US" && market !== "GB") return bad("market");
  const published = market ? catalog().published(market) : undefined;
  const q = fold(raw);
  const key = nameKey(q);
  const numeric = /^[\d. ]+$/.test(q);
  const digits = numeric ? q.replace(/[. ]/g, "") : "";
  const national = numeric && digits.length > 6;
  if (national) {
    const formats = { JP: /^(?:\d{9}|\d{4}\.\d{2}[. ]\d{3}|\d{6} \d{3})$/,
      US: /^(?:\d{8}(?:\d{2})?|\d{4}\.\d{2}\.\d{2}(?:\.\d{2})?)$/,
      GB: /^(?:\d{10}|\d{4} \d{2} \d{2} \d{2})$/ };
    if (!market || !formats[market].test(q) || /^[-‐‑–—−]|[-‐‑–—−]$/u.test(raw.normalize("NFKC").trim())) return bad("q");
  }
  const prefix = numeric ? digits.slice(0, 6) : qualifiedCode(key, raw) ?? "";
  if (numeric && !national && !/^(?:\d{2}|\d{4}|\d{6}|\d{2}[. ]\d{2}|\d{4}[. ]\d{2}|\d{2}[. ]\d{2}[. ]\d{2})$/.test(q)) bad("q");
  const words = q.split(" ");
  const buckets: HsProduct[][] = [[], [], [], []];
  const exact = prefix.length === 6 ? items.get(prefix) : undefined;
  const list = prefix.length === 6 ? (exact ? [exact] : []) : items.values();
  for (const { item, fields, names, leaf } of list) {
    if ((chapter && !item.hs6.startsWith(chapter)) || (prefix && !item.hs6.startsWith(prefix))) continue;
    const numbers = published?.get(item.hs6);
    if (published && (!numbers || (national && !numbers.includes(digits)))) continue;
    let rank = 0;
    if (q && !prefix) {
      if (names.includes(key) || leaf.includes(q) || leaf.includes(key)) rank = 0;
      else if (names.some(s => matches(s, q)) || leaf.some(s => matches(s, q))) rank = 1;
      else if (fields.some(s => matches(s, q))) rank = 2;
      else if (words.every(w => fields.some(s => matches(s, w)))) rank = 3;
      else continue;
    }
    buckets[rank]!.push(market && numbers ? withNumbers(item, market, national ? [digits] : numbers) : item);
  }
  const selected = buckets.flat();
  return { edition: "HS2022" as const, observedOn: sources.observedOn, catalogSize: items.size,
    total: selected.length, offset, limit, chapters: structuredClone(chapters),
    items: structuredClone(selected.slice(offset, offset + limit)), classificationConfirmed: false as const,
    approvalGranted: false as const, shippingAuthorized: false as const, declarationAuthorized: false as const };
}
