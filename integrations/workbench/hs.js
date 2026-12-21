"use strict";

const $ = id => document.getElementById(id);
const country = $("country");
const edition = $("edition");
const description = $("description");
let options;
let lookup;
let regionLookup;
let questions = [];
const answers = new Map();
const unknown = new Set();

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function button(text, onClick, className) {
  const node = element("button", text, className);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function details(title) {
  const node = element("details");
  node.append(element("summary", title));
  return node;
}

async function readJson(path, signal, data) {
  const request = { signal, cache: "no-store", mode: "same-origin" };
  if (data) {
    request.method = "POST";
    request.headers = { "Content-Type": "application/json" };
    request.body = JSON.stringify(data);
  }
  const response = await fetch(path, request);
  if (!response.ok) throw new Error("HS_REQUEST_FAILED");
  return response.json();
}

function links(items) {
  const list = element("ul");
  for (const { url, section } of items) {
    if (!URL.canParse(url)) continue;
    const source = new URL(url);
    if (source.protocol !== "https:" || source.username || source.password) continue;
    const li = element("li");
    const a = element("a", (section ? section + " · " : "") + source.hostname);
    a.href = source.href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    li.append(a);
    list.append(li);
  }
  return list;
}

function showCoverage(report, name) {
  const panel = $("coverage");
  const head = element("div", null, "row");
  head.append(element("h2", name + "の再確認状況"), element("span",
    report.nextDeadline ? "次の確認期限　" + report.nextDeadline : "次の確認期限は未設定", "muted"));
  panel.replaceChildren(head, element("p", "国別の個別ルール　照合可能 " + report.availableRules +
    "件 ／ 保留 " + report.heldRules + "件　　確認済み出典 " + report.availableSources + " / " + report.totalSources + "件"));
  if (["JP","US","GB"].includes(report.country)) {
    panel.append(element("p", "HS2022では、個別ルールに加えて全品目索引の6桁番号・品名・別名からも参考候補を照合します。", "muted"));
  }
  if (!report.availableRules) {
    panel.append(element("p", report.heldRules ? "期限切れまたは再確認待ちのため、現在この地域の分類候補は表示できません。"
      : "この地域の分類ルールは未収録です。", "warning spaced"));
  }
  if (report.queue.length) {
    const queue = details("保留中の分類ルールと再確認が必要な出典");
    for (const group of report.queue) {
      queue.append(element("h3", group.ruleCount + "件の分類ルールを保留中"));
      for (const reason of group.reasons) {
        queue.append(element("p", reason.id, "muted"), element("p", reason.messageJa));
      }
      queue.append(links(group.urls.map(url => ({ url }))));
    }
    panel.append(queue);
  }
  if (report.references.length) {
    const refs = details("通関手数料・輸入規制の参考資料（" + report.references.length + "件）");
    for (const ref of report.references) {
      const row = element("article", null, "review");
      const kind = ref.kind === "customs_fee" ? "通関手数料" : "輸入規制";
      const state = ref.active ? "確認済み" : ref.reviewBy && ref.reviewBy < report.date ? "確認期限切れ" : "保留";
      row.append(element("h3", kind + "　" + state + (ref.reviewBy ? "　確認期限 " + ref.reviewBy : "")),
        element("p", ref.id, "muted"));
      if (ref.findingJa) row.append(element("p", ref.findingJa));
      if (ref.evidence) row.append(links(ref.evidence));
      refs.append(row);
    }
    panel.append(refs);
  }
  panel.append(element("p", "確認期限は資料を再点検するための日付です。法令の有効期間は個別にご確認ください。", "muted spaced"));
}

async function loadCountry() {
  regionLookup?.abort();
  regionLookup = new AbortController();
  const { signal } = regionLookup;
  const region = options.destinations.find(item => item.country === country.value);
  edition.replaceChildren(...region.editions.map(id => new Option(id, id)));
  if (!region.editions.length) edition.add(new Option("未収録", ""));
  if (region.editions.includes("HS2022")) edition.value = "HS2022";
  edition.disabled = !edition.value;
  $("search").disabled = !edition.value;
  const panel = $("coverage");
  panel.hidden = false;
  panel.replaceChildren(element("p", "輸入先の資料を確認しています。", "muted"));
  try {
    const report = await readJson("/api/hs-coverage?country=" + encodeURIComponent(region.country), signal);
    if (!signal.aborted) showCoverage(report, region.nameJa);
  } catch {
    if (!signal.aborted) {
      panel.replaceChildren(element("p", "地域の再確認状況を取得できませんでした。", "warning"),
        button("再読み込み", () => selectCountry(true)));
    }
  }
}

const labels = {
  hs_heading: "品物の種類", hs_group: "品目グループ", hs_detail: "細分条件",
  function: "機能", essential_material: "主な材料", insulation: "断熱", construction: "構造",
  intended_use: "用途", presentation: "構成", manufacturing_process: "製造方法", panels: "パネル", frame: "枠",
  essential_character: "重要な特性", includes_tray_roof_shower: "付属設備", mechanism: "機構", ports: "接続口",
  hydraulic_transmission: "油圧伝動", supplied_with_catheter: "カテーテル付属", beverage_kind: "飲料の種類",
  base_material: "原料", production_method: "製法", alcohol_status: "アルコール", surface: "表面",
  diameter_cm: "直径", decoration: "装飾", primary_use: "主用途", decorative_effect: "装飾の影響",
  wall_hangers: "壁掛け具", shape: "形", dimensions_cm: "寸法", filling_state: "充填状態", eyelets: "金属環",
  operation: "操作", container_material: "容器の材質", grinding_plate_material: "刃の材質", essential_component: "主要部品",
  customs_territory: "関税領域", shell_status: "殻", fabric_construction: "生地", wearer: "着用者", sleeves: "袖",
  neckline: "襟ぐり", lower_edge: "裾", condition: "状態", printing: "印刷", filling: "詰め物", medium: "媒体",
  binding: "製本", content: "内容", reference_work: "辞典・事典", advertising: "広告", publication_type: "刊行形態",
  writing_mechanism: "筆記方式", combined_functions: "複合機能", core: "芯", sheath: "外装", connection: "接続",
  hearing_assistance: "補聴機能", integrated_player_or_radio: "再生・ラジオ機能", coating_or_other_material: "表面加工・異素材",
  manufacturing: "製造", electric_heating: "電熱機能", reuse: "再使用", electric_or_mechanical_function: "電気・機械機能",
  protective_function: "保護機能", shaft: "中棒", garden_or_beach_umbrella: "屋外設置用", electronics: "電子部品",
  hard_rubber: "硬質ゴム", cellular_structure: "気泡構造", page_content: "紙面", printed_instructional_content: "教材の印刷",
  species: "種", preparation: "調製", citrus_type: "かんきつ類の種類", fermentation: "発酵",
  immediate_packaging: "直接包装", sweetcorn: "スイートコーン", added_substances: "添加物",
  classification_purpose: "分類の目的", customs_context: "税関の取扱い", classification_context: "分類の対象",
  sheet_dimensions: "シートの寸法", fabric_finish: "生地の仕上げ", hem: "縁", zipper: "ファスナー",
  eyelet_positions: "金属環の位置", straps: "ベルト", variety: "品種", chemical_identity: "物質", purity: "純度",
  mixture_status: "混合", electrical: "電気式", customs_jurisdiction: "管轄", sweetening: "甘味料",
  flavouring: "香味", container: "容器",
  vacuum_flask: "真空保温容器", stainless_steel: "ステンレス鋼", vacuum_double_wall: "真空二重構造",
  complete_vessel: "完成した容器", beverage_storage: "飲料の保存", single_article: "単品", drinking_cup: "飲料用カップ",
  stoneware: "せっ器", fired_after_shaping: "成形後に焼成", household_tableware: "家庭用食器", porcelain: "磁器",
  shower_enclosure: "シャワー間仕切り", one_fixed_one_sliding_tempered_glass: "固定・可動各1枚の強化ガラス",
  single_sided_aluminium: "片側のアルミ部材", glass: "ガラス",
  two_fixed_flat_two_sliding_curved_tempered_glass: "固定平面・可動曲面各2枚の強化ガラス",
  full_stainless_steel: "全周ステンレス鋼", metal_frame: "金属枠", three_way_stopcock: "三方弁",
  manual_directional_valve: "手動切替弁", infusion_liquid_line: "輸液配管", beer: "ビール", malted_cereals: "麦芽穀類",
  beverage: "飲料", alcoholic: "アルコール含有", brandy: "ブランデー", wine: "ワイン", distillation: "蒸留",
  cider: "シードル", apple_juice: "リンゴ果汁", beanbag_shell: "ビーズクッション用外袋", polyester: "ポリエステル",
  dense_woven_textile: "目の詰まった織物", polyester_only: "ポリエステルのみ", rectangular: "長方形",
  about_185x132: "約185×132cm", unfilled: "未充填", eight_metal_eyelets: "金属環8個", giant_cushion_shell: "大型クッション用外袋",
  salt_grinding_mill: "塩用ミル", hand_held: "手持ち", plastic: "プラスチック", ceramic: "セラミック",
  ceramic_grinding_plate: "セラミック製の挽き刃", great_britain: "英国本土", brazil_nuts: "ブラジルナッツ",
  brazil_nuts_only: "ブラジルナッツのみ", dried_not_roasted: "乾燥・未焙煎", in_shell: "殻付き",
  whole_nuts: "ナッツの原形", mangoes: "マンゴー", mango_only: "マンゴーのみ", t_shirt: "Tシャツ",
  cotton_only: "綿のみ", knitted: "編物", adult: "成人", short: "半袖", round_without_collar_or_opening: "襟・開きなしの丸首",
  hemmed_without_tightening: "締め付けのない裾上げ", bed_sheet: "ベッドシーツ", woven: "織物", unprinted: "無地・印刷なし",
  printed_novel: "印刷した小説", paper: "紙", bound_volume: "製本済み", text_dominant_fiction: "文章主体の創作",
  not_dictionary_or_encyclopaedia: "辞典・事典以外", not_advertising_publication: "広告目的以外", non_periodical: "非定期刊行",
  single_book: "書籍1冊", ballpoint_pen: "ボールペン", ink_ball_point: "ボール式インク", complete_pen: "完成したペン",
  ordinary_writing: "通常の筆記", felt_tip_marker: "マーカーペン", felt_or_porous_tip: "フェルト・多孔質のペン先",
  graphite_pencil: "黒鉛鉛筆", graphite: "黒鉛", rigid_wood_encasing: "硬い木製の軸", fixed_core_non_propelling: "固定芯",
  ordinary_writing_or_drawing: "筆記・描画", complete_pencil: "完成した鉛筆", headphones: "ヘッドホン",
  wired_only: "有線のみ", consumer_audio_listening: "一般向け音声再生", complete_headphones: "完成したヘッドホン",
  chopsticks: "箸", bamboo_only: "竹のみ", dining_tableware: "食卓用", finished_pair: "完成した一膳",
  pair_only: "一膳のみ", saucepan: "片手鍋", stainless_steel_only: "ステンレス鋼のみ", not_cast_iron: "鋳鉄以外",
  household_cooking: "家庭での調理", complete_pot: "完成した鍋", dining_plate: "食事用皿",
  polypropylene_only: "ポリプロピレンのみ", household_food_serving: "家庭での盛り付け", reusable: "再利用可能",
  complete_plate: "完成した皿", beanie_hat: "ビーニー帽", finished_headgear: "完成した帽子", rain_umbrella: "雨傘",
  handheld_rain_protection: "手持ちの雨よけ", telescopic: "伸縮式", complete_umbrella: "完成した傘",
  jigsaw_puzzle: "ジグソーパズル", wood_only: "木のみ", recreational_puzzle: "娯楽用パズル",
  complete_puzzle: "パズル一式", puzzle_only: "パズルのみ", pencil_eraser: "鉛筆用消しゴム",
  vulcanised_rubber: "加硫ゴム", non_cellular: "非発泡", erase_pencil_marks: "鉛筆書きの消去",
  complete_eraser: "完成した消しゴム", school_exercise_book: "学習ノート", blank_or_ruled_for_handwriting: "手書き用の白紙・罫線",
  school_exercises: "学校の練習用", citrus_fruit: "かんきつ類", single_species_only: "単一種",
  clementine: "クレメンタイン", fruit: "果実", fruit_only: "果実のみ", whole: "原形のまま",
  brussels_sprouts: "芽キャベツ", brussels_sprouts_only: "芽キャベツのみ", whole_heads: "結球したまま",
  spinach: "ほうれん草", spinach_only: "ほうれん草のみ", whole_leaves: "葉のまま", mushrooms: "きのこ",
  lentinus_edodes: "シイタケ（Lentinus edodes）", shiitake_only: "シイタケのみ", dried: "乾燥",
  not_further_prepared: "追加調製なし", single_fruit_no_additives: "果実1種類・無添加", grapefruit: "グレープフルーツ",
  edible_mushroom: "食用きのこ", boletus_spp: "ヤマドリタケ属", fresh_or_chilled: "生鮮・冷蔵",
  single_mushroom_no_additives: "きのこ1種類・無添加", whole_fruiting_body: "子実体のまま", cantharellus_spp: "アンズタケ属",
  natural_honey: "天然はちみつ", natural_honey_only: "天然はちみつのみ", single_food_product: "単一食品",
  green_tea: "緑茶", tea_leaves_only: "茶葉のみ", net_content_not_over_3kg: "正味3kg以下",
  net_content_over_3kg: "正味3kg超", maize_grain: "トウモロコシの穀粒", maize_only: "トウモロコシのみ",
  dried_unworked_grains: "乾燥・未加工の穀粒", not_sweetcorn: "スイートコーン以外", sowing: "播種用",
  food_or_feed: "食用・飼料用", honey_without_comb: "巣なしのはちみつ", formal_import_statistics: "正式輸入統計",
  territory_applied_customs_law: "当該地域の適用関税法", saint_helena: "セントヘレナ",
  historical_grkn8_import_statistics_1989_2003: "GRKN8輸入統計（1989～2003年）",
  tomato: "トマト", single_commodity_only: "単一商品", apia_tokelau_import_statistics_2014_2019: "アピア・トケラウ輸入統計（2014～2019年）",
  garlic: "ニンニク", apple: "リンゴ", banana: "バナナ", not_plantain: "プランテン以外", pineapple: "パイナップル",
  kiwi: "キウイフルーツ", mate_leaves: "マテの葉", mate_only: "マテのみ", hydrofluorocarbon: "ハイドロフルオロカーボン",
  difluoromethane_hfc32: "ジフルオロメタン（HFC-32）", pure_compound: "純粋な化合物", not_mixture: "単一物質",
  bulk_standalone_chemical: "単体でのばら積み", liquefied_gas: "液化ガス",
  "1112_tetrafluoroethane_hfc134a": "1,1,1,2-テトラフルオロエタン（HFC-134a）",
  blanket: "毛布", non_electric: "非電気式", made_up_textile: "縫製済み繊維製品", federal_iraq: "イラク連邦",
  mineral_water: "鉱水", glass_container: "ガラス容器", water_only: "水のみ",
  product_type: "種類", composition: "組成", form: "形状", processing: "加工", decaffeination: "カフェイン",
  coffee_beans: "コーヒー豆", coffee_only: "コーヒーのみ", whole_beans: "粒のまま",
  roasted: "焙煎済み", unroasted: "未焙煎", not_decaffeinated: "除去していない", decaffeinated: "除去済み",
  pack_size_band: "包装量", up_to_3kg: "3kg以下", more_than_3kg: "3kg超", material: "素材",
  plate: "皿", fine_bone_china: "ボーンチャイナ", glazed: "施釉済み", about_20: "約20cm",
  letter_artwork: "文字による装飾", tableware: "食器", does_not_impair_utility: "実用性を損なわない",
  not_present_at_import: "輸入時に付属しない", filter_medium: "ろ過材", liquid_filtration: "液体のろ過",
  cellulose: "セルロース", sheet: "シート", square_side_over_36cm: "一辺36cm超の正方形",
  mineral: "鉱物", ring: "リング", none: "なし", no: "いいえ", yes: "はい", new: "新品",
  thick_single_color: "厚手の単色生地", wide_all_around: "全周に幅広の縁", filling_opening: "充填口付き",
  corners_plus_two_each_long_side: "四隅と長辺各2個", two_adjustable_matching_straps_with_end_hooks: "該当するベルト2本",
  whole_fruit: "果実のまま", fresh: "生鮮", fresh_unprepared: "未加工の生鮮品", fermented: "発酵済み",
  not_fermented: "未発酵", tea_leaves: "茶葉", tea_only: "茶のみ", orange: "オレンジ", mandarin: "マンダリン",
};

function label(value) {
  return Object.hasOwn(labels, value) ? labels[value] : value.replaceAll("_", " ");
}

function showAnswers() {
  const panel = $("answers");
  panel.hidden = !answers.size && !unknown.size;
  const list = element("div", null, "tools");
  function add(key, text) {
    const chip = button(text + " ×", () => {
      answers.delete(key);
      unknown.delete(key);
      search(true);
    }, "chip");
    chip.setAttribute("aria-label", text + " の回答を取り消す");
    list.append(chip);
  }
  for (const [key, value] of answers) add(key, label(key) + "　" + label(value));
  for (const key of unknown) add(key, label(key) + "　不明");
  panel.replaceChildren(element("p", "商品の条件・回答"), list);
}

function answer(question, value) {
  if (!value.trim()) return;
  answers.set(question.attribute, value.trim());
  unknown.delete(question.attribute);
  search(true);
}

function showQuestion(moveFocus) {
  const panel = $("questions");
  panel.replaceChildren();
  panel.hidden = !questions.length;
  if (panel.hidden) return;
  const pending = questions.filter(item => !unknown.has(item.attribute));
  const question = pending[0];
  const prompt = element("div", null, "prompt");
  panel.append(prompt);
  if (!question) {
    prompt.append(element("p", "未確認の条件が残っています。仕様が分かったら再度絞り込めます。"),
      button("不明の項目に戻る", () => {
        unknown.clear();
        showAnswers();
        showQuestion(true);
      }, "plain"));
  } else {
    prompt.append(element("p", "候補を絞り込む　残り " + pending.length + "項目", "muted"),
      element("h3", question.question));
    const choices = element("div", null, "tools");
    for (const branch of question.branches) {
      choices.append(button(label(branch.value), () => answer(question, branch.value)));
    }
    if (question.branches.length) {
      choices.append(button("どれにも該当しない", () => answer(question, "該当なし")));
    } else {
      const input = element("input");
      input.maxLength = 500;
      input.placeholder = "商品仕様を入力";
      input.setAttribute("aria-label", question.question);
      const submit = button("回答を反映", () => {
        if (input.value.trim()) answer(question, input.value);
        else input.focus();
      });
      input.addEventListener("keydown", e => {
        if (e.key === "Enter" && !e.isComposing) submit.click();
      });
      choices.append(input, submit);
    }
    choices.append(button("不明・後で確認", () => {
      unknown.add(question.attribute);
      showAnswers();
      showQuestion(true);
    }, "plain"));
    prompt.append(choices);
  }
  if (moveFocus) {
    prompt.tabIndex = -1;
    prompt.focus();
  }
}

const reasons = {
  CLASSIFICATION_SOURCE_REVIEW_EXPIRED: "資料の確認期限を過ぎています。",
  CLASSIFICATION_SOURCE_NOT_OBSERVED: "確認日前の資料です。",
  CLASSIFICATION_SOURCE_DATE_NOT_COVERED: "資料の確認期間外です。",
  CLASSIFICATION_SOURCE_SCOPE_MISMATCH: "資料の対象範囲に含まれません。",
  CLASSIFICATION_COUNTRY_EXCLUDED: "対象外の地域です。",
  CLASSIFICATION_REFERENCE_NOT_FOUND: "商品名や条件に対応する候補がありません。品名を短くするか、回答を取り消して再照合してください。",
};

function showResults(result, moveFocus) {
  const { proposal, evidence, matchedHs6 } = result;
  const count = proposal.candidates.length;
  $("count").hidden = false;
  $("count").textContent = "候補 " + matchedHs6.length + "件";
  $("status").textContent = proposal.context.country + " ／ " + proposal.context.hsEdition + "　" +
    (count ? "参考候補を表示中" : proposal.status === "review_required" ? "資料の再確認が必要です。" : "該当する候補はありません。");
  const panel = $("candidates");
  panel.replaceChildren();
  if (matchedHs6.length > count) {
    panel.append(element("p", "該当するHS6　" + matchedHs6.join("、")),
      element("p", "上位" + count + "件の詳細を表示しています。質問に回答すると全候補から絞り込めます。", "muted"));
  }
  for (const candidate of proposal.candidates) {
    const row = element("article", null, "candidate");
    const body = element("div");
    body.append(element("h3", candidate.title),
      element("p", candidate.missingAttributes.length ? "未確認の条件 " + candidate.missingAttributes.length + "項目" :
        "入力条件に一致・分類は未確定", "muted"));
    const note = details("候補の理由と出典");
    note.append(element("p", candidate.rationale));
    for (const id of candidate.sourceIds) {
      const source = evidence.find(item => item.id === id);
      note.append(element("p", id + (source ? "　確認期限 " + source.reviewBy : ""), "muted"));
    }
    row.append(element("span", candidate.hs6, "code"), body, note);
    panel.append(row);
  }
  for (const code of new Set(proposal.findings.map(item => item.code))) {
    panel.append(element("p", reasons[code] ?? "資料の対象範囲と確認期限を点検してください。", "warning"));
  }
  if (!count && proposal.status === "review_required") {
    panel.append(element("p", "対応する資料の再確認が必要なため、該当する分類を保留しています。下の地域別一覧をご確認ください。", "muted spaced"));
  }
  const sources = $("sources");
  sources.hidden = !evidence.length;
  sources.replaceChildren(element("h2", "照合した出典"));
  for (const source of evidence) {
    const article = element("article", null, "review");
    article.append(element("h3", source.id),
      element("p", "確認日 " + source.checkedOn + "　確認期限 " + source.reviewBy, "muted"),
      element("p", source.findingJa));
    if (source.pendingOriginalUrl) {
      article.append(element("strong", "登録原表は未取得です。別の公式資料で照合したHS6検索候補です。"),
        links([{ url: source.pendingOriginalUrl, section: "再取得待ちの原表" }]));
    }
    const refs = details("原典を開く（" + source.evidence.length + "件）");
    refs.append(links(source.evidence));
    article.append(refs);
    sources.append(article);
  }
  questions = result.questions;
  showQuestion(moveFocus);
  if (moveFocus && !questions.length) {
    $("result-title").tabIndex = -1;
    $("result-title").focus();
  }
}

function invalidate(message, clearAnswers = false) {
  lookup?.abort();
  questions = [];
  if (clearAnswers) {
    answers.clear();
    unknown.clear();
  }
  showAnswers();
  $("status").textContent = message;
  $("questions").hidden = $("count").hidden = $("sources").hidden = true;
  $("questions").replaceChildren();
  $("sources").replaceChildren();
  $("candidates").replaceChildren(element("p", message, "muted"));
  $("results").removeAttribute("aria-busy");
}

async function search(moveFocus = false) {
  if (!edition.value || !description.value.trim()) {
    invalidate(!edition.value ? "この地域の分類の版は未収録です。" : "商品名または説明を入力してください。");
    return;
  }
  invalidate("照合しています。");
  lookup = new AbortController();
  const { signal } = lookup;
  $("results").setAttribute("aria-busy", "true");
  const request = {
    product: {
      merchantId: "example", sku: "PREVIEW", revision: "1",
      description: description.value.trim(), attributes: Object.fromEntries(answers),
    },
    context: { country: country.value, direction: "import", date: options.date, hsEdition: edition.value },
  };
  try {
    const result = await readJson("/api/hs-preview", signal, request);
    if (signal.aborted) return;
    if (result.mode !== "candidate_only" || result.reviewedOn !== options.date) {
      invalidate("カタログまたは基準日が変わりました。画面を再読み込みしてください。");
      $("retry").hidden = false;
      return;
    }
    showResults(result, moveFocus);
  } catch {
    if (!signal.aborted) invalidate("照合に失敗しました。入力と接続を確認し、再度「候補を照合」を押してください。");
  } finally {
    if (!signal.aborted) $("results").removeAttribute("aria-busy");
  }
}

function selectCountry(retry = false) {
  const previous = edition.value;
  loadCountry();
  if (retry && [...edition.options].some(item => item.value === previous)) edition.value = previous;
  if (description.value.trim()) search();
  else invalidate(edition.value ? "商品名または説明を入力してください。" : "この地域の分類の版は未収録です。");
}

function example() {
  answers.clear();
  unknown.clear();
  country.value = "JP";
  description.value = "Tシャツ";
  selectCountry();
}

async function initialize() {
  $("retry").hidden = true;
  invalidate("カタログを読み込んでいます。", true);
  try {
    options = await readJson("/api/hs-options");
    const { coverage, destinations, date } = options;
    country.replaceChildren(...destinations.map(item => new Option(item.nameJa + " (" + item.country + ")", item.country)));
    $("date").textContent = "照合基準日　" + date + "（日本時間）";
    $("overview").textContent = "全体で " + destinations.length + "地域中 " + coverage.countries.length +
      "地域に照合可能な分類があります。　カタログ " + coverage.catalogVersion;
    country.disabled = description.disabled = $("example").disabled = $("reset").disabled = false;
    const code = new URLSearchParams(location.search).get("hs6");
    if (code && /^[0-9]{6}$/.test(code)) {
      const market = new URLSearchParams(location.search).get("market");
      country.value = ["US", "GB"].includes(market) ? market : code === "271600" ? "US" : "JP";
      description.value = code;
      selectCountry();
    } else example();
  } catch {
    invalidate("カタログを読み込めませんでした。接続を確認してください。");
    $("retry").hidden = false;
  }
}

$("product").addEventListener("submit", event => {
  event.preventDefault();
  search(true);
});
$("reset").addEventListener("click", () => {
  description.value = "";
  invalidate("商品の条件をリセットしました。新しい商品名を入力してください。", true);
  description.focus();
});
description.addEventListener("input", () => invalidate("商品を変更しました。「候補を照合」で検索できます。", true));
country.addEventListener("change", () => selectCountry());
edition.addEventListener("change", () => search());
$("example").addEventListener("click", example);
$("retry").addEventListener("click", initialize);
initialize();
