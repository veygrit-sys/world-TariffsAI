// Loaded by the loopback workbench. Opening index.html directly runs the offline example.
(() => {
  "use strict";
  const originalIntro = document.querySelector(".intro").innerHTML;
  const sample = document.querySelector(".sample-label");
  const live = document.createElement("section");
  live.id = "engine-results";
  live.setAttribute("aria-label", "関税エンジンの照会結果");
  gid("step-list").before(live);
  const toggle = document.createElement("button");
  toggle.className = "top-link";
  toggle.type = "button";
  toggle.textContent = "操作例に切替";
  toggle.style.marginLeft = "auto";
  const design = document.querySelector('[data-action="design"]');
  design.style.marginLeft = "0";
  design.before(toggle);
  let active = true,
    tab = 0,
    data = null,
    requestId = 0,
    deadlineTimer = null,
    refreshing = false;
  const statusLabels = {
    assigned: "確認済み",
    candidate_selected: "候補あり",
    needs_attributes: "追加質問",
    ambiguous: "複数候補",
    review_required: "要確認",
    unsupported: "未対応",
    current: "根拠一致",
    failed: "取得失敗",
    manual: "手動確認",
    stale: "取得期限超過",
    unobserved: "未取得",
    baseline: "初回取得",
    changed: "変更を検知",
    unchanged: "前回と同一",
    incomplete: "一部取得失敗",
    provided: "報告あり",
    prepare_for_review: "準備が必要",
    check_requirement: "要否を確認",
    not_supplied: "契約記録なし",
    ready: "契約記録あり",
    estimated: "概算取得",
    blocked: "受付保留",
    outside_scope: "対象外",
    missing_information: "不足あり",
    available_for_review: "担当確認待ち",
    route_review: "経路を要確認",
    domestic_review: "国内取引を要確認",
    official_sources_only: "公的照会先のみ",
    other_dates_only: "別日付の税表のみ",
    reference_for_date: "参考資料あり",
    published_for_date: "対象日の公表税表あり",
    territory_review: "領域要確認",
  };
  const documentNames = {
    COMMERCIAL_INVOICE: "商業インボイス",
    PACKING_LIST: "包装明細書",
    TRANSPORT_DOCUMENT: "運送書類",
    VALUE_EVIDENCE: "取引価格の根拠",
    IMPORT_DECLARATION: "輸入申告書",
    EXPORT_DECLARATION: "輸出申告書",
    ORIGIN_EVIDENCE: "原産地の根拠",
    PREFERENCE_EVIDENCE: "特恵の根拠",
  };
  const categories = {
    customs_duty: "基本関税",
    additional_duty: "追加関税",
    import_vat_gst: "輸入VAT・GST",
    excise: "物品税",
    customs_fee: "税関手数料",
    carrier_fee: "配送会社手数料",
    checkout_tax: "購入時税",
  };
  const word = (v) => statusLabels[v] ?? v;
  const textSafe = (v) => escapeHtml(String(v ?? "未取得"));
  const dateText = (v) =>
    v ? new Date(v).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", hour12: false }) + " JST" : "未取得";
  const value = (v) => (v ? textSafe(v.currency + " " + v.value) : "確認中");
  const codes = (values) =>
    values.length
      ? `<details class="source-list"><summary>判定理由のコード（${values.length}件）</summary><ul>${values.map((x) => `<li><code>${textSafe(x)}</code></li>`).join("")}</ul></details>`
      : "";
  function showIntro() {
    if (!data) return;
    document.querySelector(".intro").innerHTML =
      `<div><div class="eyebrow">加盟店コンソール <span>/</span> <span class="mono">${textSafe(data.id)}</span></div><h1>越境注文の確認</h1><p class="subtitle">${data.sampleOrder ? "サンプル注文でエンジンを照会" : "指定した注文の照会結果"} · 輸入予定日 ${textSafe(data.paperwork.draft.importDate)}</p></div><div class="route-detail"><span class="small-label">発送国から仕向国</span><div class="route"><strong>${textSafe(data.route[0])}</strong><span class="route-line"></span><strong>${textSafe(data.route[1])}</strong></div></div>`;
  }
  const choiceNames = { vacuum_double_wall: "真空二重構造" };
  function classificationFields(row, index) {
    const questions = row.attributeQuestions
      .map((q, i) => {
        const id = "options-" + index + "-" + i;
        return `<label class="field"><span>${textSafe(q.label)}</span><input data-spec-key="${textSafe(q.key)}" maxlength="100" list="${id}" placeholder="仕様書で確認した値"><datalist id="${id}">${q.choices.map((v) => `<option value="${textSafe(choiceNames[v] ?? v)}">${textSafe(v)}</option>`).join("")}</datalist></label>`;
      })
      .join("");
    return `<details class="source-list attribute-form" data-line-index="${index}"><summary>仕様を補って候補を再照会</summary><p>仕入先の仕様書で確認した項目を入力してください。</p><div class="formgrid">${questions}</div><details class="source-list"><summary>別の属性を入力</summary><div class="formgrid"><label class="field"><span>商品台帳の属性名</span><input data-extra-key maxlength="49"></label><label class="field"><span>確認した値</span><input data-extra-value maxlength="100"></label></div></details><div class="actions"><button class="secondary" type="button" data-live="preview">候補を再照会</button></div><p class="feedback preview-response" aria-live="polite" hidden></p></details>`;
  }
  function clsView() {
    return (
      data.classification
        .map(
          (r, i) =>
            `<div class="preview"><div class="row-split"><strong class="mono">${textSafe(r.sku)}</strong>${tag(word(r.status), r.confirmed ? "good" : "warn")}</div><p>HS6　<strong>${textSafe(r.hs6 ?? "確認中")}</strong></p>${r.questions.map((q) => `<p>${textSafe(q)}</p>`).join("")}${codes(r.reasons)}${classificationFields(r, i)}</div>`,
        )
        .join("") + codes(data.classificationIssues)
    );
  }
  function rulesView() {
    const c = data.compliance;
    return (
      facts([
        ["通関準備", word(c.status)],
        ["対象日の税表", word(c.tariffCoverage)],
        ["配送会社の請求先照合", word(c.carrierBilling)],
      ]) +
      (c.checks.length
        ? c.checks
            .map(
              (x) =>
                `<div class="preview"><strong>${textSafe(x.title)}</strong><p>${textSafe(x.condition)}</p>${x.sources.map((u, i) => `<a href="${textSafe(u)}" target="_blank" rel="noopener noreferrer">公的根拠 ${i + 1}</a>`).join(" ／ ")}</div>`,
            )
            .join("")
        : feedback(
            "この注文に一致する同梱の規制情報はありません。対象の規制や配送会社の引受条件を担当者に確認してください。",
          )) +
      codes(c.missing)
    );
  }
  function pricesView() {
    const p = data.pricing;
    return `<p class="note">${p.status === "estimated" ? "対象注文の根拠・担当承認・請求先を照合しました。" : "根拠または担当承認がそろうまで、購入者向け総額は保留します。"}</p>
      <div class="totals"><div><span>購入時のお支払い</span><strong>${value(p.now)}</strong></div><div><span>輸入時のお支払い見込み</span><strong>${value(p.arrival)}</strong></div></div>
      ${billRows([...p.charges.map((c) => [textSafe(categories[c.category] ?? c.category), value(c.amount)]), ["購入者の総負担見込み", value(p.total), true]])}${codes(p.holds)}
      ${data.route[1] === "US" ? `<details id="us-lookup" class="source-list"><summary>米国の最新公表税表を調べる</summary><p>HS6または米国の8・10桁税番で、原本の税率欄を検索します。原産地、追加関税、脚注、適用日の照合は別途必要です。</p><label class="field"><span>HSコード・米国税番</span><input id="us-code" maxlength="14" placeholder="例 9617.00" value="${textSafe(data.classification.find((r) => r.hs6)?.hs6 ?? "")}"></label><div class="actions"><button class="secondary" type="button" data-live="lookup-us">原本を検索</button></div><div id="us-results" aria-live="polite"></div></details>` : ""}`;
  }
  function docsView() {
    const d = data.paperwork.draft;
    return `<p class="note">商品明細と必要書類を、発行者と通関担当が確認するために書き出せます。</p>
      ${d.items
        .map(
          (i) =>
            `<div class="preview"><strong>${textSafe(i.description)}</strong>${facts([
              ["数量・原産国", i.quantity + " 個 ／ " + i.origin],
              ["商品代", i.goodsValue.currency + " " + i.goodsValue.value],
              ["確認済みの国内税番", i.confirmedTariffCode ?? "担当確認待ち"],
            ])}</div>`,
        )
        .join("")}
      ${checks(d.requestedDocuments.map((i) => [textSafe(documentNames[i.code] ?? i.code), textSafe(word(i.status)), i.status === "provided" ? "good" : "warn"]))}
      <div class="actions"><button type="button" class="primary" data-live="export">確認用の下書き（JSON）を保存</button></div><p class="meta">状態は下書きです。発行者承認と外部提出は別途行います。</p>`;
  }
  function renderLive() {
    if (!active || !data) return;
    showIntro();
    const texts = [
      data.classification.every((r) => r.confirmed) && data.classification.length ? "確認済み" : "担当確認",
      word(data.compliance.status),
      word(data.pricing.status),
      "下書き",
    ];
    const sources = data.references
      .map(
        (x) =>
          `<li><strong>${textSafe(x.country)}　${textSafe(word(x.status))}</strong><br>公式版　${textSafe(x.edition ?? (x.observedAt ? "原本に版表記なし" : "未取得"))}<br>最終取得　${textSafe(dateText(x.observedAt))}<br>取得文書　${x.documentCount} 件　${x.observationResult ? textSafe(word(x.observationResult)) : ""}${x.status === "failed" ? `<br>最終試行　${textSafe(dateText(x.attemptedAt))}<br>${x.failureReasons.map(textSafe).join(" ／ ")}` : ""}<br>${x.sourceUrls.map((u, i) => `<a href="${textSafe(u)}" target="_blank" rel="noopener noreferrer">原本 ${i + 1}</a>`).join(" ／ ")}</li>`,
      )
      .join("");
    live.innerHTML = `<nav class="step-list" aria-label="エンジン照会の工程">${stages.map((s, i) => `<button type="button" class="step" data-live-tab="${i}" ${tab === i ? 'aria-current="step"' : ""}><span class="step-no">${i + 3}</span><b>${s.name}</b><small>${textSafe(texts[i])}</small></button>`).join("")}</nav>
      <div class="work-grid"><section class="panel main-panel"><div class="panel-heading"><div><div class="overline">工程 ${tab + 3} ／ ${stages[tab].owner}</div><h2 tabindex="-1" id="live-title">${stages[tab].title}</h2></div>${tag(texts[tab])}</div>${[clsView, rulesView, pricesView, docsView][tab]()}</section>
      <aside><section class="panel assistant-panel"><h2 class="section-title" style="margin-top:0">公式原本の更新状況</h2>
      <p class="quiet">${data.observationFeed === "remote" ? "自動監視の最新記録" : data.observationFeed === "local" ? "指定した監視台帳" : "オンライン台帳を取得できないため同梱記録を参照"}</p><ul class="events">${sources}</ul>
      <p class="meta">注文の審査で確認した原本と照合します。確認日時　${textSafe(dateText(data.checkedAt))}</p><button type="button" class="secondary" data-live="refresh">再照会</button></section>
      <details id="customs-ask" class="panel assistant-panel source-list"><summary>この注文の通関について質問</summary><p>注文の仕向地・輸入予定日に対応する資料を照会します。</p><label class="field"><span>質問</span><input id="workbench-question" maxlength="600" placeholder="例　輸入時に用意する書類は？"></label><div class="actions"><button type="button" class="secondary" data-live="ask">根拠を照会</button></div><div id="workbench-answer" aria-live="polite"></div></details></aside></div>`;
  }
  const errorView = () => {
    live.innerHTML =
      '<div class="panel main-panel"><h2>照会結果を取得できません</h2><p>注文ファイルとサーバー側の根拠を確認してください。</p><div class="actions"><button class="secondary" data-live="refresh">再照会</button></div></div>';
  };
  async function refresh() {
    const seq = ++requestId;
    clearTimeout(deadlineTimer);
    refreshing = true;
    data = null;
    live.innerHTML = '<p role="status" class="feedback">注文と最新の根拠を照会しています。</p>';
    try {
      const res = await fetch("/api/review", { cache: "no-store" });
      if (!res.ok) throw new Error();
      const next = await res.json();
      if (seq !== requestId || !active) return;
      if (next.pricing.expiresAt && Date.parse(next.pricing.expiresAt) <= Date.now()) throw new Error();
      data = next;
      renderLive();
      if (next.pricing.expiresAt)
        deadlineTimer = setTimeout(
          refresh,
          Math.min(2_147_483_000, Math.max(1, Date.parse(next.pricing.expiresAt) - Date.now())),
        );
    } catch {
      if (seq === requestId && active) {
        data = null;
        errorView();
      }
    } finally {
      if (seq === requestId) refreshing = false;
    }
  }
  function setMode(useReal) {
    active = useReal;
    requestId++;
    refreshing = false;
    clearTimeout(deadlineTimer);
    sample.textContent = active ? "エンジン照会" : "操作見本";
    toggle.textContent = active ? "操作例に切替" : "エンジン照会へ";
    gid("step-list").style.display = active ? "none" : "";
    document.querySelector("main > .work-grid").style.display = active ? "none" : "";
    document.querySelector("main > footer").style.display = active ? "none" : "";
    live.hidden = !active;
    if (active) refresh();
    else document.querySelector(".intro").innerHTML = originalIntro;
  }
  live.addEventListener("click", async (event) => {
    const b = event.target.closest("button");
    if (!b) return;
    if (b.hasAttribute("data-live-tab")) {
      tab = Number(b.dataset.liveTab);
      renderLive();
      gid("live-title")?.focus({ preventScroll: true });
      return;
    }
    if (b.dataset.live === "refresh") {
      refresh();
      return;
    }
    if (b.dataset.live === "ask") {
      const out = gid("workbench-answer"),
        question = gid("workbench-question").value.trim();
      if (!question) {
        out.textContent = "質問を入力してください。";
        return;
      }
      b.disabled = true;
      out.textContent = "根拠資料を照会しています。";
      try {
        const res = await fetch("/api/ask", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ question }),
        });
        if (!res.ok) throw new Error();
        const answer = await res.json();
        out.innerHTML =
          `<p>${textSafe(answer.summary)}</p>` +
          answer.evidence
            .map(
              (e) =>
                `<div class="preview published-line"><strong>${textSafe(e.title)}</strong><p>${textSafe(e.current ? e.text : "適用状況は再確認が必要です。原本を参照してください。")}</p>${e.sources.map((s) => `<a href="${textSafe(s.url)}" target="_blank" rel="noopener noreferrer">${textSafe(s.title)}</a>`).join(" ／ ")}</div>`,
            )
            .join("");
      } catch {
        out.textContent = "根拠資料を照会できません。";
      } finally {
        b.disabled = false;
      }
      return;
    }
    if (b.dataset.live === "lookup-us") {
      const out = gid("us-results");
      b.disabled = true;
      out.textContent = "米国税表の原本を照合しています。";
      try {
        const res = await fetch(
          "/api/us-published-rate?code=" + encodeURIComponent(gid("us-code").value.trim()),
          { cache: "no-store" },
        );
        if (res.status === 400) {
          out.textContent = "6桁、8桁または10桁の税番を入力してください。";
          return;
        }
        if (!res.ok) throw new Error();
        const result = await res.json();
        const fmt = (v) => v ?? "この行に記載なし";
        out.innerHTML =
          `<p>${textSafe(result.edition)} ／ 一致 ${result.matches} 行（先頭 ${result.lines.length} 行）</p>` +
          result.lines
            .map(
              (r) =>
                `<div class="preview published-line"><b class="mono">${textSafe(r.code)}</b><p>${textSafe(r.description)}</p>${facts(
                  [
                    ["一般（General）", fmt(r.general)],
                    ["特別（Special）", fmt(r.special)],
                    ["第2欄（Other）", fmt(r.other)],
                  ],
                )}${r.hasNotes ? "<p>原本の脚注・追加条件を確認</p>" : ""}</div>`,
            )
            .join("") +
          `<p><a href="${textSafe(result.sourceUrl)}" target="_blank" rel="noopener noreferrer">USITC公式原本</a></p>`;
      } catch {
        out.textContent = "最新の原本を確認できません。税率照会を保留しました。";
      } finally {
        b.disabled = false;
      }
      return;
    }
    if (b.dataset.live === "export" && data) {
      const payload = { digest: data.paperwork.digest, draft: data.paperwork.draft };
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }),
      );
      const a = document.createElement("a");
      a.href = url;
      a.download = "customs-draft-" + data.paperwork.digest.slice(0, 12) + ".json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      return;
    }
    if (b.dataset.live === "preview") {
      const form = b.closest(".attribute-form");
      const row = data.classification[Number(form.dataset.lineIndex)];
      const out = form.querySelector(".preview-response");
      out.hidden = false;
      const attributes = Object.create(null);
      for (const field of form.querySelectorAll("[data-spec-key]")) {
        const value = field.value.trim();
        if (!value) continue;
        const q = row.attributeQuestions.find((q) => q.key === field.dataset.specKey);
        attributes[q.key] = q.choices.find((c) => choiceNames[c] === value) ?? value;
      }
      const key = form.querySelector("[data-extra-key]").value.trim(),
        extra = form.querySelector("[data-extra-value]").value.trim();
      if ((key && !extra) || (!key && extra)) {
        out.textContent = "追加する属性名と値の両方を入力してください。";
        return;
      }
      if (key) attributes[key] = extra;
      if (!Object.keys(attributes).length) {
        out.textContent = "仕様書で確認した値を入力してください。";
        return;
      }
      out.textContent = "分類を照会しています。";
      b.disabled = true;
      try {
        const res = await fetch("/api/classification-preview", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ itemId: row.itemId, sku: row.sku, attributes }),
        });
        if (!res.ok) throw new Error();
        const result = await res.json();
        out.textContent = [
          word(result.status),
          result.hs6 ? "HS6候補 " + result.hs6 : "HS6は確認中",
          ...result.questions,
          ...result.reasons,
        ].join(" ／ ");
      } catch {
        out.textContent = "指定した属性を照会できませんでした。";
      } finally {
        b.disabled = false;
      }
    }
  });
  toggle.addEventListener("click", () => setMode(!active));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && active) refresh();
  });
  setInterval(() => {
    if (
      active &&
      !document.hidden &&
      !refreshing &&
      !live.querySelector(".attribute-form[open],#us-lookup[open],#customs-ask[open]")
    )
      refresh();
  }, 60000);
  setMode(true);
})();
