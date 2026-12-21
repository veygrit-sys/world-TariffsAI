# 手数料・輸入規制の再照合

2026年12月21日（日本時間）。[PR #27 のデータ](https://github.com/veygrit-sys/world-TariffsAI/blob/392bad726877d066f758ed093a6901612bbefea5/data/reference-reviews.json) を基準に、手数料15件と輸入規制23件を再点検した。手数料15件と輸入規制22件は参考情報としての判定を維持できる。南アフリカの1件は保留を続ける。ここでの期限はシステムの次回確認期限を指し、法令の有効期限を示すものではない。

[各判定、照合した条件、原典URL・該当箇所、期間テストの結果](../../monitoring/references-p0.json) はすべて **#27 時点** の比較用記録である。運用中の判定・期限は [最新の確認台帳](../../data/reference-reviews.json) で確認する。

## 調査の範囲

重複を除いた85 URLを政府機関や税関等の公開資料に照合した。照合手段はURLごとに次のように記録している。

|手段|URL数|確認できた範囲|
|---|---:|---|
|`official_text`|66|公式ページまたはPDFの本文を公開ウェブ経由で参照|
|`official_index`|18|本文の直接参照ができず、同じ公式資料の検索索引上の抜粋で確認|
|`unavailable`|1|南アフリカの現行一覧の明細を確認できず|

37件の内訳は本文で照合した27件、本文と検索索引を併用した9件、索引に限定された1件（ニュージーランドのIHS）。索引は原典への到達や全条文の取得を保証しない。とくにニュージーランドの[販売用食品の登録手続](https://www.mpi.govt.nz/import/importing-food-and-beverages/registering-as-a-food-importer)もMPIの公開索引で補足した。申告、費用の請求、輸入の許可必須判定には使用しない。

## 重要な差異と再確認の条件

- バハマの[通商案内](https://www.bahamastradeinfo.gov.bs/trade-facilitation/import-procedures/)に上限500バハマドルの表記が残る。[2026年改正規則](https://laws.bahamas.gov.bs/cms/images/LEGISLATION/AMENDING/2026/2026-0057S/2026-0057S.pdf)の第2条により7月1日以降は1,500。運賃等を算入するかは個別に照会する。
- ニュージーランドの[商業輸入者登録](https://www.customs.govt.nz/business/import/start-importing/register-as-a-commercial-importer)は1,000NZドル超とする。[輸入者コード](https://www.customs.govt.nz/business/import/lodge-your-import-entry/client-codes)と[供給者コード](https://www.customs.govt.nz/business/import/lodge-your-import-entry/supplier-codes-and-names)の案内に合わせ、ちょうど1,000も確認する。
- メキシコの[2026年SAT別表](https://www.sat.gob.mx/minisitio/NormatividadRMFyRGCE/documentos2026/rmf/anexos/Anexo-4-RMF-2026_DOF-28122025.pdf#page=8)にある461.61と462ペソは調整前後の違い。2027年版にそのまま持ち越さない。ブラジルでは[申告方式の段階移行](https://www.gov.br/receitafederal/pt-br/assuntos/aduana-e-comercio-exterior/manuais/despacho-de-importacao/sistemas/duimp/migracao-da-di-para-duimp)に伴い、DIを利用できるか申告ごとに確認する。
- 南アフリカの[3月4日の公表](https://www.sars.gov.za/latest-news/updated-prohibited-and-restricted-imports-and-exports-list-14/)にある18税番は登録済みの18件と完全一致。[11月6日の更新記事](https://www.sars.gov.za/latest-news/updated-prohibited-and-restricted-imports-and-exports-list-24/)は玩具等の衛生検査を扱う。[更新一覧からリンクされた同日版の表](https://www.sars.gov.za/wp-content/uploads/Docs/ProhibitedGoods/6-November-2026-Prohibited-and-Restricted-Imports-and-Exports-list.xlsx)は取得できなかった。次回はSARSの最新版で全18行の輸入欄、許可機関、除外条件を比較する。確認前に8桁の税番から許可必須とは判断しない。

再照合した範囲で12月29日から31日の間にこれら37件の表示条件を変更する根拠は見つからなかった。年内の参考提示を継続する場合も年末までに再確認する。新たな改訂が判明した資料は先に見直す。

## #27 時点の表示試験

確認台帳のSHA-256と対象38件の内容の一致を確認し、対象日と照会日を独立に変えて、8条件の各件の表示可否を検査した。#27のまま更新しない場合、12月21日と28日は15件と22件を表示し、29日はどちらも0件。照会日が決定前の場合や、対象日と照会日の片方だけが期限後の場合にも対象外となった。

再現には #27 のコミットを含むGit履歴とインストール済みの依存パッケージが必要。次のコードは当時の台帳をメモリ内で照合する。公開資料の再取得は含まない。

```bash
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { loadDataset } from './src/dataset.ts'
import { execFileSync } from 'node:child_process'
import { reviewedReference, referenceDigest, loadReferenceReviews } from './src/reference-reviews.ts'
const d = loadDataset()
const report = JSON.parse(readFileSync('monitoring/references-p0.json', 'utf8'))
const baseline = execFileSync('git', ['show', report.baselineCommit + ':data/reference-reviews.json'])
assert.equal(createHash('sha256').update(baseline).digest('hex'), report.reviewSha256)
d.referenceReviews = loadReferenceReviews(d, JSON.parse(baseline))
const bases = [...d.customsFeeReferences, ...d.importControlReferences]
assert.equal(new Set(report.references.map(r => r.id)).size, bases.length)
assert.equal(report.references.length, bases.length)
for (const r of report.references) {
  const base = bases.find(b => b.id === r.id)
  const source = d.referenceReviews.find(s => s.id === r.id)
  assert.equal(source.baseSha256, referenceDigest(base))
  assert.equal(r.decision, source.decision)
  assert.equal(r.reviewBy, source.reviewBy)
  assert.deepEqual(r.evidence.map(e => e.url), source.evidence.map(e => e.url))
  if (r.id === 'za_itac_petroleum') assert.deepEqual(base.appliesWhen.tariffCodes, report.sars20260304)
}
for (const w of report.windows) {
  const active = bases.filter(b => reviewedReference(d, b, w.date, w.asOf))
  const visible = w.date >= report.asOfJst && w.date <= report.baselineReviewBy &&
    w.asOf >= report.asOfJst && w.asOf <= report.baselineReviewBy
  const expected = report.references.filter(r => visible && r.decision === 'verified').map(r => r.id)
  assert.deepEqual(active.map(b => b.id).sort(), expected.sort())
  assert.equal(active.filter(b => 'terms' in b).length, w.fees)
  assert.equal(active.filter(b => !('terms' in b)).length, w.controls)
  console.log(w)
}
JS
```
