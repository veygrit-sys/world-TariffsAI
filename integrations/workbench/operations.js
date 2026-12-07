(() => {
  const el = (id) => document.getElementById(id);
  const labels = {
    rows: "申告明細",
    exceptions: "要確認",
    registrationCases: "登録申請",
    balances: "許可残高",
    workpapers: "還付資料",
    unclaimedReexports: "請求資料未作成の再輸出",
    lots: "保税在庫",
    licensedRecords: "取引記録",
    publicSeries: "公的統計",
    review_required: "要確認",
    ready_for_handoff: "引渡し準備済み",
    expert_review_required: "分類担当者の確認待ち",
    review_candidates: "分類候補",
    no_match_on_checked_list: "取得したリストでは一致なし",
    review_match: "名称の一致候補",
    published_reference: "公表原文",
    refresh_required: "更新確認待ち",
    supplier_evidence_required: "仕入先証明待ち",
    rule_met_for_review: "原産地規則の条件を充足・要審査",
    rule_not_met: "原産地規則の条件を満たさない",
    current_list_required: "リスト更新待ち",
    received: "提携先受領",
    accepted: "提携先受付",
    rejected: "提携先差戻し",
  };
  let report,
    active = 0,
    offset = 0,
    searchToken = 0;
  function detail(parent, key, value) {
    const li = document.createElement("li"),
      d = document.createElement("details"),
      s = document.createElement("summary"),
      pre = document.createElement("pre");
    const id =
      typeof value === "object" && value
        ? value.id ||
          value.sku ||
          value.order ||
          value.party ||
          value.lot ||
          value.license ||
          value.bom ||
          value.period ||
          value.code
        : value;
    s.textContent =
      [labels[key] || key, id, labels[value?.status] || value?.status]
        .filter(Boolean)
        .join(" · ") || "詳細";
    pre.textContent = JSON.stringify(value, null, 2);
    d.append(s, pre);
    li.append(d);
    parent.append(li);
  }
  function render() {
    if (!report) return;
    const stage = report.stages[active],
      data = stage.result,
      filter = el("filter").value.toLowerCase().trim();
    el("title").textContent = stage.number + ". " + stage.title;
    const entries = Array.isArray(data)
      ? data.map((v) => ["", v])
      : Object.entries(data).flatMap(([k, v]) =>
          Array.isArray(v) ? v.map((item) => [k, item]) : [],
        );
    const services = {
      classification: ["expert"],
      vat: ["vat", "registration"],
      customs: ["customs"],
      security: ["security"],
      origin: ["supplier"],
      drawback: ["drawback"],
    };
    for (const d of report.partnerDeliveries.filter((row) =>
      (services[stage.id] || []).includes(row.kind),
    )) {
      entries.push(["引渡し履歴", d]);
      for (const r of report.partnerResults.filter(
        (receipt) => receipt.delivery === d.id,
      ))
        entries.push(["提携先の回答", r]);
    }
    if (stage.id === "impact") {
      for (const h of report.sourceHolds || []) entries.push(["注文保留", h]);
      for (const m of report.sourceInbox || [])
        entries.push(["加盟店への通知", m]);
    }
    if (stage.id === "commerce")
      for (const intake of report.channelIntakes || [])
        entries.push(["受注取込の確認", intake]);
    const visible = entries.filter(([, v]) =>
      JSON.stringify(v).toLowerCase().includes(filter),
    );
    el("status").textContent = visible.length
      ? visible.length + "件"
      : filter
        ? "該当する記録はありません。"
        : "この工程に該当する記録はありません。";
    const list = el("records");
    list.replaceChildren();
    for (const [key, value] of visible.slice(0, 200)) detail(list, key, value);
    if (visible.length > 200)
      el("status").textContent +=
        "のうち先頭200件を表示。絞り込みまたは保存で全件を確認できます。";
    Array.from(el("stages").children).forEach((b, i) =>
      b.setAttribute("aria-pressed", String(i === active)),
    );
  }
  const watchLabels = {
    baseline: "初回の原本を確認",
    unchanged: "登録資料の変更なし",
    changed: "登録資料に変更あり",
    incomplete: "一部の原本を取得できず要確認",
    manual: "手動確認待ち",
    overdue: "更新期限超過",
    unobserved: "この加盟店で未取得",
  };
  let sourceRequest = 0;
  async function showSources() {
    const request = ++sourceRequest;
    const list = el("source-links");
    list.replaceChildren();
    if (!el("official-sources").open) return;
    el("source-status").textContent = "取得中";
    try {
      const params = new URLSearchParams({
        country: el("coverage-country").value,
        scope: "sources",
      });
      const response = await fetch("/api/operations/catalog?" + params);
      if (!response.ok) throw Error();
      const { publications } = await response.json();
      if (request !== sourceRequest) return;
      for (const doc of publications) {
        const a = document.createElement("a"),
          li = document.createElement("li");
        a.href = doc.url;
        a.textContent = doc.authority || new URL(doc.url).hostname;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        const status =
          doc.status === "observed"
            ? "原本を取得"
            : doc.status === "registered_link"
              ? "参照先"
              : doc.status;
        li.append(
          a,
          "　" + status + (doc.stamp ? "　" + doc.stamp.slice(0, 10) : ""),
        );
        if (doc.note) li.append(document.createElement("br"), doc.note);
        list.append(li);
      }
      el("source-status").textContent = publications.length + "件";
    } catch {
      if (request === sourceRequest)
        el("source-status").textContent = "公式資料を取得できませんでした。";
    }
  }
  el("official-sources").ontoggle = showSources;
  function showDestination() {
    showSources();
    const row = report?.destinationCoverage[el("coverage-country").value];
    if (!row) return;
    const when = row.attemptedAt
      ? "（" +
        new Date(row.attemptedAt).toLocaleString("ja-JP", {
          timeZone: "Asia/Tokyo",
        }) +
        " 日本時間）"
      : "";
    const feeds = row.indexedFeeds.length
      ? row.indexedFeeds.join("、")
      : "未取込";
    el("coverage-detail").textContent =
      "公的資料の照合　" +
      watchLabels[row.status] +
      when +
      "　検索できる品目表　" +
      feeds;
  }
  function renderCoverage() {
    const select = el("coverage-country"),
      previous = select.value || "JP";
    const countries = Object.entries(report.destinationCoverage);
    const indexed = countries.filter(([, v]) => v.indexedFeeds.length).length;
    const reviewed = countries.filter(([, v]) =>
      ["baseline", "unchanged", "changed"].includes(v.status),
    ).length;
    el("coverage-count").textContent =
      "対象 " +
      countries.length +
      "仕向地　期限内に資料を照合 " +
      reviewed +
      "　品目表の取込済み " +
      indexed;
    select.replaceChildren();
    for (const [code, row] of countries)
      select.add(new Option(row.name + "（" + code + "）", code));
    select.value = previous;
    showDestination();
  }
  el("coverage-country").onchange = showDestination;
  async function load() {
    try {
      const res = await fetch("/api/operations");
      if (!res.ok) throw Error();
      const { mode, report: next } = await res.json();
      report = next;
      el("context").textContent =
        (mode === "demo"
          ? "操作見本・架空データ"
          : "加盟店 " + report.merchant) +
        "　確認日 " +
        report.asOf +
        "　公式資料の監視 " +
        report.watchedCountries +
        "仕向地";
      el("intake").hidden = mode !== "merchant";
      renderCoverage();
      el("stages").replaceChildren();
      report.stages.forEach((s, i) => {
        const b = document.createElement("button");
        b.textContent = s.number + ". " + s.title;
        b.onclick = () => {
          active = i;
          render();
        };
        el("stages").append(b);
      });
      render();
    } catch {
      el("context").textContent =
        "業務記録を取得できませんでした。接続先と加盟店の設定を確認してください。";
    }
  }
  el("import-form").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const file = el("manifest").files[0];
      if (!file || file.size > 1024 * 1024) throw Error();
      const res = await fetch("/api/operations/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: await file.text(),
      });
      if (!res.ok) throw Error();
      const data = await res.json();
      el("import-status").textContent =
        data.added + "件の変更を取り込みました。";
      await load();
    } catch {
      el("import-status").textContent =
        "取込を確認できませんでした。加盟店、記録の版、ファイル形式を確認してください。";
    }
  };
  el("reload").onclick = load;
  el("filter").oninput = render;
  el("save").onclick = () => {
    if (!report) return;
    const stage = report.stages[active],
      a = document.createElement("a");
    const url = URL.createObjectURL(
      new Blob(
        [
          JSON.stringify(
            {
              merchant: report.merchant,
              asOf: report.asOf,
              cycle: report.digest,
              stage,
            },
            null,
            2,
          ),
        ],
        { type: "application/json" },
      ),
    );
    a.href = url;
    a.download = "veygrit-" + stage.id + ".json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  async function lookup(more) {
    const token = ++searchToken,
      query = el("query").value.trim(),
      country = el("country").value.trim().toUpperCase();
    const pos = more ? offset + 25 : 0,
      params = new URLSearchParams({
        country,
        scope: el("catalog-scope").value,
        offset: String(pos),
        [/^\d+$/.test(query) ? "code" : "words"]: query,
      });
    try {
      const res = await fetch("/api/operations/catalog?" + params);
      if (!res.ok) throw Error();
      const data = await res.json();
      if (token !== searchToken) return;
      offset = pos;
      el("lookup-status").textContent = data.total
        ? data.total +
          "件中 " +
          (pos + 1) +
          "–" +
          (pos + data.rows.length) +
          "件を表示"
        : el("catalog-scope").value === "international"
          ? "取得済みの国際HS 2022分類に一致する品目はありません。"
          : "取得済みの公表税表に一致する税番はありません。";
      el("found").replaceChildren();
      for (const r of data.rows) detail(el("found"), r.code, r);
      el("next").disabled = pos + data.rows.length >= data.total;
    } catch {
      if (token === searchToken) {
        el("lookup-status").textContent =
          "国コード・検索条件を確認してください。";
        el("next").disabled = true;
        el("found").replaceChildren();
      }
    }
  }
  el("lookup").onsubmit = (e) => {
    e.preventDefault();
    lookup(false);
  };
  el("catalog-scope").onchange = () => {
    el("found").replaceChildren();
    el("next").disabled = true;
    if (el("query").value.trim()) lookup(false);
  };
  el("next").onclick = () => lookup(true);
  load();
})();
