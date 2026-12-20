"""Local HS6 retrieval. No tariff, origin, dispatch or clearance decisions."""
from collections import Counter
from math import log, sqrt
import re
import unicodedata

MODEL = "hs6-knn-jp20261031-v1"
_MIN_SCORE = 0.25
_MIN_MARGIN = 0.035
# Each label is deliberately narrower than its legal subheading. Examples are
# synthetic descriptions, not rulings or customer data. Sources: customs_ai.md.
_SAMPLES = {
    "090111": ("未焙煎・カフェイン未除去のコーヒー豆",
        "未焙煎 コーヒー豆 カフェイン未除去", "珈琲生豆 カフェイン除去なし",
        "caffeinated green coffee beans", "unroasted coffee beans not decaffeinated"),
    "090112": ("未焙煎・カフェイン除去済みのコーヒー豆",
        "未焙煎 カフェイン除去 コーヒー豆", "デカフェ 珈琲生豆",
        "decaf green coffee beans", "unroasted decaffeinated coffee beans"),
    "090121": ("焙煎・カフェイン未除去のコーヒー豆",
        "焙煎済み カフェイン未除去 コーヒー豆", "深煎り 珈琲豆 カフェイン除去なし",
        "roasted caffeinated coffee beans", "roasted coffee beans not decaffeinated"),
    "090122": ("焙煎・カフェイン除去済みのコーヒー豆",
        "デカフェ 焙煎 コーヒー豆", "カフェイン除去済み 焙煎 珈琲豆",
        "roasted decaf coffee beans", "decaffeinated roasted coffee beans"),
    "482010": ("紙製のメモ帳・雑記帳",
        "紙製メモ帳", "紙の雑記帳 ノート", "paper notepad", "bound paper notebook"),
    "482020": ("紙製の練習帳",
        "紙製の練習帳", "紙の学習用練習帳", "paper exercise book", "school exercise book paper"),
    "490191": ("印刷・製本した辞典",
        "紙の国語辞典", "印刷した辞書", "printed dictionary", "paperback dictionary"),
    "490199": ("印刷・製本した小説",
        "印刷した小説", "紙の小説 文庫本", "printed novel", "paperback novel"),
    "610910": ("綿製の編み物のTシャツ",
        "綿100% メリヤス編み Tシャツ", "綿100% ニット Tシャツ",
        "knitted t-shirt 100% cotton", "cotton 100% knit t-shirt"),
    "610990": ("ポリエステル製の編み物のTシャツ",
        "ポリエステル100% メリヤス編み Tシャツ", "ポリエステル100% ニット Tシャツ",
        "knitted t-shirt 100% polyester", "polyester 100% knit t-shirt"),
    "691110": ("磁器製の飲用マグカップ",
        "磁器製のマグカップ", "飲用マグカップ 磁器", "porcelain mug", "porcelain drinking mug"),
    "691200": ("陶器製の飲用マグカップ",
        "陶器製のマグカップ", "飲用マグカップ 陶器", "earthenware mug", "stoneware drinking mug"),
    "851713": ("スマートフォン本体",
        "携帯電話 スマートフォン本体", "スマホ本体", "smartphone handset", "smartphone mobile phone"),
    "960810": ("ボールペン",
        "油性ボールペン", "ノック式ボールペン", "ballpoint pen", "ball point pen black ink"),
    "960820": ("フェルトペン",
        "フェルトペン", "フェルトペン 油性マーカー", "felt tip pen", "felt tip marker"),
    "960830": ("万年筆",
        "筆記用万年筆", "インク式万年筆", "fountain pen", "ink fountain pen"),
    "960840": ("シャープペンシル",
        "シャープペンシル", "シャーペン 筆記用", "mechanical pencil", "propelling pencil"),
    "960910": ("木軸に芯を収めた鉛筆",
        "木軸鉛筆", "木製のえんぴつ", "wood cased pencil", "wooden graphite pencil"),
}


def _normal(text):
    text = unicodedata.normalize("NFKC", text).casefold()
    text = re.sub(r"[-‐‑–—]", " ", text)
    text = re.sub(r"\bt\s*shirts?\b|ティーシャツ", "tシャツ", text)
    text = re.sub(r"\b(pens?|books?|notebooks?|pencils?|beans?|mugs?|novels?|markers?)\b",
                  lambda m: m[0].rstrip("s"), text)
    return " ".join(text.split())


def _coffee_state(text):
    without_green = re.sub(r"未焙煎|焙煎前|生豆|\b(?:unroasted|green)\b", "", text)
    without_regular = re.sub(r"カフェイン(?:未除去|除去なし)|\b(?:not decaffeinated|caffeinated)\b", "", text)
    green = without_green != text
    roasted = bool(re.search(r"焙煎|深煎り|浅煎り|\broasted\b", without_green))
    regular = without_regular != text
    decaf = bool(re.search(r"カフェイン除去|デカフェ|\bdecaf(?:feinated)?\b", without_regular))
    return green, roasted, regular, decaf


def _terms(text):
    # Character grams cross word boundaries to tolerate kana and spacing
    # variants. Lexical tokens help preserve English word identity.
    chars = "".join(c for c in text if c.isalnum() or c == "%")
    terms = Counter(re.findall(r"[a-z]{3,}", text))
    for n in (2, 3, 4):
        terms.update("#" + chars[i:i+n] for i in range(len(chars) - n + 1))
    # Explicit attributes retain the meaning of negated terms across languages.
    if re.search(r"珈琲|コーヒー|\bcoffee\b", text):
        for tag, present in zip(("green", "roast", "regular", "decaf"), _coffee_state(text)):
            if present:
                terms["@" + tag] += 1
    return terms


def _vector(terms):
    # Unseen features still increase the norm, limiting spurious matches.
    # State tags stand in for multiple correlated grams in longer phrases.
    values = {term: (5 if term.startswith("@") else 1 + log(count)) * _IDF.get(term, _UNSEEN)
              for term, count in terms.items()}
    norm = sqrt(sum(x*x for x in values.values())) or 1
    return {term: value / norm for term, value in values.items()}


_DOCS = [(hs, sample, _terms(_normal(sample)))
         for hs, (_, *examples) in _SAMPLES.items() for sample in examples]
_DF = Counter(term for _, _, terms in _DOCS for term in terms)
_UNSEEN = 1 + log(len(_DOCS) + 1)
_IDF = {term: _UNSEEN - log(count + 1) for term, count in _DF.items()}
_INDEX = [(hs, sample, _vector(terms)) for hs, sample, terms in _DOCS]


def _rank(text):
    query = _vector(_terms(text))
    nearest = {}
    for hs, sample, vector in _INDEX:
        score = sum(query.get(term, 0) * weight for term, weight in vector.items())
        nearest[hs] = max(nearest.get(hs, (0, "")), (min(1.0, score), sample))
    return sorted(((score, hs, sample) for hs, (score, sample) in nearest.items()), reverse=True)


# Product-specific cross-checks are independent of similarity. For example,
# "unroasted" and "roasted" are nearly identical for a character model.
_FAMILIES = {
    "09": (r"珈琲|コーヒー|\bcoffee\b", "豆の状態、焙煎の有無、カフェイン除去の有無を確認してください。"),
    "48": (r"メモ帳|雑記帳|ノート|練習帳|\b(?:notebook|notepad|exercise book)\b", "紙製か、練習帳か雑記帳かを確認してください。"),
    "49": (r"辞典|辞書|小説|\b(?:dictionary|novel)\b", "製本した紙の印刷物か、辞典か小説かを確認してください。"),
    "61": (r"t\s*シャツ", "Tシャツの編み方、素材、繊維別の混用率を確認してください。"),
    "69": (r"マグカップ|\bmug\b", "飲用の器か、磁器製か陶器製かを確認してください。"),
    "85": (r"スマートフォン|スマホ|\bsmartphone\b", "スマートフォン本体か、付属品だけかを確認してください。"),
    "96": (r"ボールペン|フェルトペン|万年筆|シャープペン|シャーペン|鉛筆|えんぴつ|筆記具|\b(?:pen|pencil|marker)\b",
           "筆記具の方式、ペン先または軸の構造、本体か替え芯かを確認してください。"),
}
_UNSUPPORTED = (
    r"ではない|でない|じゃない|を除く|用の|専用|入りの|以外|部品|だけ|替え?芯|替え?インク|詰替|セット|一式|混[合紡]|"
    r"ケース|カバー|キャップ|スタンド|充電器|保護|フィルム|ホルダ|詰め?合|および|及び|補充|本体用|"
    r"削り|画面|ぬいぐるみ|模型|型の|ストラップ|ペン先|消しゴム|ボールペン用|印刷機|芯のみ|芯だけ|"
    r"乳幼児|玩具|フィギュア|カートリッジ|用インク|人形|除去せず|未加工|無線充電|"
    r"\b(?:for|not|except|without|parts?|sets?|assorted|kits?|bundles?|and|plus|or|mixed|blends?|"
    r"cases?|covers?|toys?|spares?|stands?|nibs?|sharpeners?|figures?|machines?|cartridges?|repair|refills?|"
    r"holders?|chargers?|screens?|protectors?|straps?|accessor(?:y|ies)|caps?)\b|[+&/;]"
)
_HAZARD = r"電池|バッテリ|リチウム|エアゾール|香水|\b(?:batter(?:y|ies)|lithium|aerosol|perfume)\b"
_GENERIC = r"商品|雑貨|ギフト|贈り物|衣類|サンプル|見本|日用品|\b(?:gifts?|samples?|goods|items?|clothes|clothing|stuff|merchandise)\b"


def _consistent(hs, text):
    def has(p):
        return bool(re.search(p, text))

    if hs.startswith("09"):
        green, roasted, regular, decaf = _coffee_state(text)
        return (has(r"豆|\bbean\b") and not has(r"殻|缶|飲料|ミル|抽出|粉|インスタント|\b(?:ground|instant|drink|grinder|extract)\b")
                and green != roasted and regular != decaf
                and (hs[4] == "1") == green and (hs[5] == "1") == regular)
    if hs.startswith("61"):
        if (has(r"織物|布帛|ベビー|乳児|ナイロン|羊毛|麻|絹|\b(?:woven|baby|infant|fabric|wool|silk|linen|nylon)\b")
                or not has(r"編み|ニット|\b(?:knit|knitted|crocheted)\b")
                or re.findall(r"[0-9.]+\s*%", text) != ["100%"]):
            return False
        cotton = has(r"綿|コットン|\bcotton\b")
        poly = has(r"ポリエステル|\bpolyester\b")
        return cotton != poly and (hs == "610910") == cotton
    if hs.startswith("48") and (not has(r"紙|\bpaper\b") or has(r"電子|パソコン|\b(?:digital|laptop)\b")):
        return False
    if hs.startswith("49") and (not has(r"紙|印刷|文庫本|\b(?:printed|paperback)\b") or has(r"電子|\bebook\b")):
        return False
    if hs.startswith("69") and has(r"陶磁|ガラス|プラスチック|ステンレス|\b(?:glass|steel|plastic)\b"):
        return False
    if hs == "851713":
        return has(r"本体|\b(?:handset|mobile phone)\b")
    signatures = {
        "482010": r"メモ帳|雑記帳|ノート|\b(?:notepad|notebook)\b",
        "482020": r"練習帳|\bexercise book\b",
        "490191": r"辞典|辞書|\bdictionary\b",
        "490199": r"小説|\bnovel\b",
        "691110": r"磁器|\bporcelain\b",
        "691200": r"陶器|\b(?:stoneware|earthenware)\b",
        "960810": r"ボールペン|\bball ?point pen\b",
        "960820": r"フェルトペン|\bfelt tip (?:pen|marker)\b",
        "960830": r"万年筆|\bfountain pen\b",
        "960840": r"シャープペン|シャーペン|\b(?:mechanical|propelling) pencil\b",
        "960910": r"鉛筆|えんぴつ|\bpencil\b",
    }
    if hs == "960910" and not has(r"木製|木軸|\b(?:wooden|wood cased)\b"):
        return False
    matches = [code for code, pattern in signatures.items() if has(pattern)]
    if "960840" in matches and "960910" in matches and not has(r"鉛筆|えんぴつ|木製|木軸|\bwood"):
        matches.remove("960910")
    return matches == [hs]


def classify(description: str) -> dict:
    """Return one defensible reference match or abstain. Never echo input."""
    result = {"candidates": [], "warnings": [], "questions": [], "abstain": True, "model": MODEL}
    warnings = result["warnings"]

    def hold(reason, question="具体的な品名、素材、用途、加工状態を1品目ずつ確認してください。"):
        warnings.append(reason)
        result["questions"].append(question)
        return result

    if (type(description) is not str or not 1 <= len(description) <= 512
            or not all(c.isprintable() or c == "　" for c in description)):
        return hold("品名は1行512文字以内で入力してください。")
    text = _normal(description)
    groups = [group for group, (pattern, _) in _FAMILIES.items() if re.search(pattern, text)]
    hazard = re.search(_HAZARD, text)
    if "85" in groups or hazard:
        warnings.append("電池・危険物の有無と輸送条件を別途確認してください。")
    if re.search(_GENERIC, text):
        warnings.append("用途や総称だけでは品目が特定できません。")
    if len(groups) != 1 or hazard or re.search(_UNSUPPORTED, text.replace("not decaffeinated", "")):
        return hold("対象外、複合品または別途確認が必要な品目です。")
    group = groups[0]
    question = _FAMILIES[group][1]
    (score, hs, example), (next_score, _, _) = _rank(text)[:2]
    if not hs.startswith(group) or not _consistent(hs, text):
        return hold("商品の特徴が不足しているか、候補と一致しません。", question)
    if score < _MIN_SCORE or score - next_score < _MIN_MARGIN:
        return hold("類似例が乏しいか、複数候補の差が小さいため保留します。", question)
    result["abstain"] = False
    result["candidates"].append({
        "hs": hs, "label": _SAMPLES[hs][0], "score": round(score, 4),
        "reason": f"参照例「{example}」に近く、特徴を照合。日本税関 2026年10月31日版 第{group}類。類似度は確率ではありません。",
    })
    warnings.append("6桁は参考候補です。輸出入国の適用日・国内細分、現物の仕様を担当者が確認してください。")
    return result
