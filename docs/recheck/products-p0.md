# 日米英のHS2022質問付き候補の再点検

2026年12月21日（日本時間）に[PR #27の実装](https://github.com/veygrit-sys/world-TariffsAI/tree/392bad726877d066f758ed093a6901612bbefea5)を検証した。対象は品目番号から質問を提示する機能。国別の個別ルールや税率は別に管理する。

## 原本の比較

[登録済みの99 URLとSHA-256](../../data/hs2022/sources.json) を用い、空の作業ディレクトリへ再取得した。全99件で既取得原本とバイト列が一致した。再生成した4分割の品目索引と原典一覧もリポジトリのものと一致した。

| 原典 | 再取得と確認範囲 |
| --- | --- |
| [国連Comtrade H6](https://comtradeapi.un.org/files/v1/app/reference/H6.json) | HS2022の未特定品集計999999を除き96類・1,228項・5,612細分 |
| [日本税関](https://www.customs.go.jp/tariff/2026_10_31/index.htm) | 2026年10月31日現在の96類の表を取得。品目欄の6桁が5,611件で重複なし。国連表との差は271600のみ。日本向けは引き続き対象外 |
| [USITC](https://hts.usitc.gov/download) | 第1〜97類の6・8・10桁の25,285行から先頭6桁を抽出。5,612種類が国連表と一致 |
| [英国DBT](https://www.api.gov.uk/dbt/uk-global-tariff-commodities/) | v4.0.1689で12月21日から31日まで各日の有効行を検査。毎日26,028行の先頭6桁は6,916種類。国連表と共通の5,612種類を使用し、残る1,304種類は除外 |

この一致は公表版の番号の対応を示す。国内細分、税率、貨物の正しい分類、翌年度の改訂は別途確認する。再取得時点が同じ日のため、別の日の資料を確認したことにはならない。

## 再現手順

Node.js 24系とPython 3を使う。保存済みのファイルは再取得されないので毎回空のディレクトリを指定する。原本はコミットしない。

```bash
raw=$(mktemp -d)
python3 -m operations.hs_products "$raw" --fetch
node --max-old-space-size=192 scripts/verify-hs-products.ts
python3 - "$raw" <<'PY'
from pathlib import Path
import csv, json, sys
from operations.hs_products import structure
p = Path(sys.argv[1])
codes = structure(json.loads((p / 'un.json').read_bytes()))
with (p / 'uk.csv').open(encoding='utf-8-sig', newline='') as f:
    rows = list(csv.DictReader(f))
for n in range(21, 32):
    day = f'2026-12-{n}'
    ids = [r['item_id'][:6] for r in rows if r['suffix'] == '80'
           and len(r['item_id']) == 10 and r['item_id'].isdigit()
           and r['validity_start'] <= day
           and (r['validity_end'] == '#NA' or day <= r['validity_end'])]
    assert (len(ids), len(set(ids)), len(codes - set(ids))) == (26028, 6916, 0)
PY
```

[既存の全件検証レポート](../../monitoring/hs2022-products-20261221.json)と再実行結果が一致した。日本向けの別名6,952種類のうち8種類では個別ルールが優先され、残りで16,840通りの質問回答を検査した。

## 期限の境界

PR #27での期限は12月28日。期限当日23時59分59.999秒に全16,835組で候補を確認し、全41,975属性に回答した後も元の番号が残った。輸入日と照会日の片方だけ、または両方が翌日になる50,505組では候補と根拠を返さず、期限切れの理由を返した。承認・申告・出荷はいずれも許可しない。固定版検索は独立して利用できる。

以下はPR #27での再現例。更新後は `THROUGH` に [質問付き候補の確認期限](../../src/product-preview.ts) を指定する。

```bash
THROUGH=2026-12-28 node --max-old-space-size=192 --input-type=module <<'JS'
import assert from "node:assert/strict";
import { loadDataset } from "./src/dataset.ts";
import { loadClassificationCatalog } from "./src/classification-catalog.ts";
import { ClassificationPreview } from "./src/classification-preview.ts";
import { searchHsProducts } from "./src/hs-products.ts";
const data = loadDataset();
const preview = new ClassificationPreview(loadClassificationCatalog({}, data), data);
const end = process.env.THROUGH;
const now = new Date(end + "T23:59:59.999+09:00");
const later = new Date(now.getTime() + 1);
const next = new Date(later.getTime() + 32400000).toISOString().slice(0, 10);
let verified = 0, answers = 0, held = 0;
for (let offset = 0; offset < 5612; offset += 100) {
  const page = searchHsProducts(new URLSearchParams({ limit: "100", offset: String(offset) }));
  for (const { hs6, countries } of page.items) for (const country of countries) {
    function probe(date, clock, attributes = {}) {
      const r = preview.propose({
        product: { merchantId: "test", sku: "sample", revision: "1", description: hs6, attributes },
        context: { country, direction: "import", date, hsEdition: "HS2022" },
      }, clock);
      assert.equal(r.approvalGranted || r.declarationAuthorized || r.shippingAuthorized, false);
      return r;
    }
    const r = probe(end, now);
    assert.deepEqual(r.matchedHs6, [hs6]);
    assert.ok(r.questions.length);
    const attrs = Object.fromEntries(r.questions.map(q => [q.attribute, q.branches[0].value]));
    answers += r.questions.length;
    const f = probe(end, now, attrs);
    assert.deepEqual(f.matchedHs6, [hs6]);
    assert.equal(f.questions.length, 0);
    verified++;
    for (const [date, clock] of [[end, later], [next, now], [next, later]]) {
      const x = probe(date, clock);
      assert.deepEqual(x.matchedHs6, []);
      assert.equal(x.evidence.length, 0);
      assert.ok(x.proposal.findings.some(t => t.code === "CLASSIFICATION_SOURCE_REVIEW_EXPIRED"));
      held++;
    }
  }
}
assert.deepEqual([verified, answers, held], [16835, 41975, 50505]);
console.log({ verified, answers, held });
JS
```
