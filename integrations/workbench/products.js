"use strict";

const $ = id => document.getElementById(id);
const query = $("q");
const chapter = $("chapter");
const market = $("market");
const results = $("results");
const pageSize = 20;
const countries = new Map([["JP", "日本"], ["US", "米国"], ["GB", "英国"]]);
let current;
let request;
let original;

function node(tag, text, style) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  if (style) item.className = style;
  return item;
}

function copyButton(code) {
  const button = node("button", "コピー", "copy");
  button.type = "button";
  button.setAttribute("aria-label", "HSコード " + code.textContent + " をコピー");
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = "コピー済み";
      $("feedback").textContent = code.textContent + " をコピーしました。";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = "選択済み";
      $("feedback").textContent = "コードを選択しました。端末のコピー操作をご利用ください。";
    }
    setTimeout(() => { button.textContent = "コピー"; }, 2500);
  });
  return button;
}

// Keep parent descriptions visible. A leaf such as "その他" is ambiguous on its own.
function hierarchy(path, heading, language) {
  const list = node("ol", null, "path");
  list.lang = language;
  list.setAttribute("aria-label", language === "ja" ? "分類の階層" : "English classification");
  for (const [index, name] of path.entries()) {
    const row = node("li");
    if (index === 0) row.append(node("strong", heading));
    row.append(node("span", name));
    list.append(row);
  }
  return list;
}

function product(item, chapters) {
  const article = node("article", null, "entry");
  const numbers = node("div", null, "number");
  const code = node("code", item.hs6);
  const heading = item.hs6.slice(0, 4);
  const compare = node("button", heading + " 内で比較", "compare");
  compare.type = "button";
  compare.setAttribute("aria-label", heading + " 内で比較　" + item.hs6 + " と先頭4桁が同じ品目を表示");
  compare.addEventListener("click", () => compareHeading(heading));
  numbers.append(code, copyButton(code), compare);
  const body = node("div");
  const ja = item.pathJa?.filter(Boolean) ?? [];
  const en = item.pathEn?.filter(Boolean) ?? [];
  const path = ja.length ? ja : en;
  const title = node("h3", path.at(-1) || item.aliases?.[0] || "品名未収録");
  if (!ja.length && en.length) title.lang = "en";
  const group = item.hs6.slice(0, 2);
  const category = chapters.get(group);
  body.append(node("p", "第" + group + "類　" + (category?.nameJa ?? "") + "　／　第" + item.heading + "項", "meta"), title);
  if (path.length > 1) body.append(hierarchy(path.slice(0, -1), item.heading, ja.length ? "ja" : "en"));
  if (!ja.length) body.append(node("p", en.length ? "日本語品名は未収録のため英語品名を表示しています。" : "日本語品名は未収録です。", "meta"));

  const aliases = [...new Set(item.aliases ?? [])].filter(name => !path.includes(name));
  if (aliases.length) body.append(node("p", "検索用の別名　" + aliases.join("、"), "meta"));
  if (ja.length && en.length) {
    const details = node("details");
    details.append(node("summary", "英語品名"), hierarchy(en, item.heading, "en"));
    body.append(details);
  }
  const meta = node("div", null, "meta");
  const matched = [...new Set(item.countries)].map(id => countries.get(id) ?? id);
  meta.append(node("span", matched.length ? "税番の先頭6桁を確認済み　" + matched.join("・") : "地域別の税番は未照合"));
  const publication = item.publication;
  if (publication) {
    const box = node("details", null, "numbers");
    const label = { JP: "輸入統計品目番号", US: "HTS掲載番号", GB: "品目ID（中間階層を含む）" }[publication.market];
    box.open = publication.numbers.length <= 6;
    box.append(node("summary", countries.get(publication.market) + "の" + label + "　" + publication.numbers.length + "件"));
    for (const number of publication.numbers) box.append(node("code", number));
    box.append(node("p", "番号の掲載を確認した範囲です。この商品の申告番号は未確定です。", "meta"));
    body.append(box);
  }
  const sourceUrl = publication?.url ?? item.sourceUrl;
  if (URL.canParse(sourceUrl)) {
    const source = new URL(sourceUrl);
    if (source.protocol === "https:" && !source.username && !source.password) {
      const link = node("a", "原典を開く（" + source.hostname + "）");
      link.href = source.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.setAttribute("aria-label", item.hs6 + " の原典を新しいタブで開く " + source.hostname);
      meta.append(link);
    }
  }
  const guided = node("a", "輸入先別に条件を照合");
  guided.href = "/hs?hs6=" + item.hs6 + (publication ? "&market=" + publication.market : "");
  guided.setAttribute("aria-label", item.hs6 + " の輸入条件を照合");
  meta.append(guided);
  body.append(meta);
  article.append(numbers, body);
  return article;
}

function message(text, label, onClick) {
  const box = node("div", null, "notice");
  const button = node("button", label);
  button.type = "button";
  button.addEventListener("click", onClick);
  box.append(node("p", text), button);
  results.replaceChildren(box);
}

function render(report, filters) {
  const { chapters, catalogSize, items, offset, limit, total } = report;
  const groups = new Map(chapters.map(row => [row.chapter, row]));
  if (!chapter.value || groups.has(chapter.value)) {
    const selected = chapter.value;
    chapter.replaceChildren(new Option("すべての類", ""),
      ...chapters.map(row => new Option("第" + row.chapter + "類　" + row.nameJa + "（全" + row.count + "件）", row.chapter)));
    chapter.value = selected;
  }
  chapter.disabled = false;
  $("size").textContent = chapters.length + "類 ／ " + catalogSize.toLocaleString("ja-JP") + "品目　取得日 " + report.observedOn;
  const scope = [countries.get(filters.market), filters.chapter && "第" + filters.chapter + "類", filters.q && "「" + filters.q + "」"].filter(Boolean);
  $("summary").textContent = scope.length ? scope.join("　") + "の検索結果" : "全品目";
  const count = total.toLocaleString("ja-JP") + "件";
  $("status").textContent = items.length ? count + "中 " + (offset + 1) + "～" + (offset + items.length) + "件を表示" : count;
  current = { ...filters, offset, limit };
  if (!items.length) {
    if (filters.chapter && filters.q) {
      message("選択した類では見つかりませんでした。", "同じ商品名・番号ですべての類を検索", () => {
        query.value = filters.q;
        market.value = filters.market;
        chapter.value = "";
        search();
      });
    } else {
      message("該当する品目がありません。輸入先、番号、商品名を確認してください。", "全品目を表示", () => showExample(""));
    }
    return;
  }
  results.replaceChildren(...items.map(item => product(item, groups)));
  $("pagination").hidden = total <= limit;
  $("prev").disabled = offset === 0;
  $("next").disabled = offset + limit >= total;
  $("page").textContent = Math.floor(offset / limit) + 1 + " / " + Math.ceil(total / limit) + "ページ";
}

async function search(offset = 0, focus = true) {
  request?.abort();
  request = new AbortController();
  const { signal } = request;
  const filters = { q: query.value.normalize("NFKC").trim(), chapter: chapter.value, market: market.value };
  const params = new URLSearchParams({ limit: String(pageSize), offset: String(offset) });
  if (filters.q) params.set("q", filters.q);
  if (filters.market) params.set("market", filters.market);
  if (filters.chapter) params.set("chapter", filters.chapter);
  $("status").textContent = "検索しています。";
  $("summary").textContent = "検索結果";
  $("pagination").hidden = true;
  results.setAttribute("aria-busy", "true");
  results.replaceChildren();
  try {
    const response = await fetch("/api/hs-products?" + params, { signal, mode: "same-origin", cache: "no-store" });
    if (response.status === 400 || response.status === 422) {
      if (signal.aborted) return;
      $("status").textContent = "検索条件を確認してください。";
      message("HSは2・4・6桁です。国内番号は輸入先を選び、日本は9桁、米国は8・10桁、英国は10桁の数字で入力してください。",
        "入力を修正", () => query.focus());
      return;
    }
    if (!response.ok) throw new Error("HS_PRODUCTS_UNAVAILABLE");
    const report = await response.json();
    if (signal.aborted) return;
    render(report, filters);
  } catch {
    if (signal.aborted) return;
    $("status").textContent = "品目を取得できませんでした。";
    message("入力と接続を確認し、もう一度お試しください。", "再試行", () => search(offset));
  } finally {
    if (!signal.aborted) {
      results.removeAttribute("aria-busy");
      if (focus) $("summary").focus();
    }
  }
}

function compareHeading(heading) {
  if (!original) {
    original = current;
    const pageNumber = Math.floor(original.offset / original.limit) + 1;
    $("original-search").textContent = "比較前　" + $("summary").textContent + "（" + pageNumber + "ページ目）";
    $("comparison").hidden = false;
  }
  market.value = current.market;
  query.value = heading;
  chapter.value = "";
  search();
}

function endComparison() {
  original = undefined;
  $("comparison").hidden = true;
}

function showExample(value) {
  endComparison();
  query.value = value;
  if (!value) market.value = "";
  chapter.value = "";
  search();
}

function page(direction) {
  // Always paginate the displayed search, even if the input has since been edited.
  query.value = current.q;
  market.value = current.market;
  chapter.value = current.chapter;
  search(current.offset + direction * current.limit);
}

$("filters").addEventListener("submit", event => {
  event.preventDefault();
  endComparison();
  search();
});
$("back").addEventListener("click", () => {
  const { q, chapter: group, offset } = original;
  query.value = q;
  market.value = original.market;
  chapter.value = group;
  endComparison();
  search(offset);
});
market.addEventListener("change", () => search(0, false));
chapter.addEventListener("change", () => search(0, false));
for (const example of document.querySelectorAll("[data-example]")) {
  example.addEventListener("click", () => showExample(example.textContent));
}
$("all").addEventListener("click", () => showExample(""));
$("prev").addEventListener("click", () => page(-1));
$("next").addEventListener("click", () => page(1));
const initial = new URLSearchParams(window.location.search);
const initialQuery = initial.get("q");
if (countries.has(initial.get("market"))) market.value = initial.get("market");
if (initialQuery !== null) query.value = initialQuery.slice(0, query.maxLength);
search(0, false);
