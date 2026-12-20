# 通関・電子通関・通関書類の共通評価設計（RT-20261220-006-A）
2026-12-20。状態 proposed（有限合成検算のみ）。主担当 world-TariffsAI。既存 [TH-TARIFF](./global-theory/README.md) の応用研究。基礎理論・既存AS正本の変更なし。産業タグ: 越境商取引、物流、通関。個別産業・国・言語・事業者は原文の条件のみを継承し、不明は null。国別制度・税関領域・手続・データ版・許諾を別軸で保存。17管理テーマを3共通評価枠に集約するが、仮説同値・実証完了ではない。

## 根拠と依存
- [WCO Data Model](https://www.wcoomd.org/datamodel) は越境データ・メッセージの共通化を扱う。[2026-07-15公表](https://www.wcoomd.org/en/media/newsroom/2026/july/the-wco-data-model-at-30-wco-celebrates-three-decades-of-data-interoperability.aspx) は4.3.0を説明。各国の採用版・適用税率・個別項目の正当性は別検証。
- [UN/CEFACT Recommendation 33 (2020-09)](https://unece.org/info/publications/pub/21827) は単一窓口・情報再提出削減の指針。権限の無条件共有、すべての申告項目の同値は含意しない。
- [AS-026](https://github.com/veygrit-sys/Address-Systems-Engineering/blob/43503784928b4784792a994ac707b9fef4b8d502/research/AS-026.md) 役割別最小開示、[AS-030](https://github.com/veygrit-sys/Address-Systems-Engineering/blob/43503784928b4784792a994ac707b9fef4b8d502/research/AS-030.md) 取消と時間、[AS-060](https://github.com/veygrit-sys/Address-Systems-Engineering/blob/43503784928b4784792a994ac707b9fef4b8d502/research/AS-060.md) 版付き更新、[AS-086](https://github.com/veygrit-sys/Logistics-Informatics/blob/b60e724821420aa24bb91cad31ddd4563aea69f4/research/AS-086.md) 国・制度版・郵便番号原表記。旧固定版と現HEADのblob一致確認済み。依存として参照し、通関法的判定の証明ではない。
- [既存通関運用](https://github.com/veygrit-sys/world-TariffsAI/blob/b99914dae90a75bf65585c9b0cf27b214739273e/README.md) と [正本索引](https://github.com/veygrit-sys/world-TariffsAI/blob/b99914dae90a75bf65585c9b0cf27b214739273e/research/global-theory/README.md) を維持。Commerce-Informatics は取引・電子商社、Address-Oriented-Protocol は通信、Logistics-Informatics は輸送責任を担当。税務・決済・一般貿易書類の複合テーマは今回保留。

## 3共通評価枠
1. 通関準備: 法域・手続・版・出典・商品分類・原産地・仕向地を分離し、根拠不足時は保留。評価: 誤確定率、保留率、根拠再現率。公的判定との比較が必要。
2. 電子通関: 申告ID、操作ID、版、権限、受付結果を分離し、送信成功と当局受理を区別。評価: 重複送信、状態不一致、復旧時間、可用性。実当局の試験は未実施。
3. 通関書類: 型・元表記・法域・役割・版・変換根拠を保持。評価: 往復意味保存、誤再利用、欠損、最小開示。一般電子貿易書類の権利移転は対象外。

## 元CI-ID・適用範囲・工程（閉区間）
### 通関準備・根拠付き判定
- nordic-eastern/東欧横断／通関 6417-6426 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/nordic-eastern.md))
- japan/日本共通／通関 9707-9716 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/japan.md))
- korea/東アジア／通関 10957-10966 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/korea.md))
- taiwan/台湾／通関 11197-11206 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/taiwan.md))
- chinese-speaking/共通／通関 11627-11636 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/chinese-speaking.md))
- southeast-asia/ASEAN／通関 14307-14316 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/southeast-asia.md))
- south-asia/共通／通関 16307-16316 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/south-asia.md))
- central-asia/共通／通関 17737-17746 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/central-asia.md))
- west-asia/共通／通関 18807-18816 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/west-asia.md))
- west-asia/GCC／通関 20927-20936 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/west-asia.md))
- asia-integration/共通／通関 21307-21316 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/asia-integration.md))
- africa-common/通関 24367-24376 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/africa-common.md))

### 電子通関・送信状態
- asia-integration/貿易書類／電子通関 23377-23396 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/asia-integration.md))
- africa-trade/電子通関 28397-28416 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/africa-trade.md))

### 通関書類・項目保存
- nordic-eastern/東欧共通／通関書類 5967-5976 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/nordic-eastern.md))
- central-southern/中欧共通／通関書類 6627-6636 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/central-southern.md))
- central-southern/南欧共通／通関書類 7187-7196 ([原文](https://github.com/veygrit-sys/Commerce-Informatics/blob/eb557b7128d72bc9997394866609abfa94cca023/research/regions/central-southern.md))
全190 IDの原題と範囲を照合。10/20工程を削除せず、原文に保持。各工程の証拠・状態は未検証のまま。独立仮説は後続精査に残す。

## 合成反例（実行済み）
異なる法域・役割・版・原表記の16件から256順序対を作る。正解は同じレコードのみ（16対）、他240対は根拠なし再利用禁止。数値化だけでは先頭ゼロと法域等が消える。厳格一致は明示的な異法域写像を検討しない保守的下限。実税関データや法令の適合性試験ではない。結果 {"pairs":256,"truth":16,"naiveFP":240,"scopedFP":0,"scopedFN":0}。
再現: Node.js で以下を実行。
```js
const records=[];
for(const jurisdiction of ["A","B"]) for(const role of ["importer","exporter"])
  for(const version of [1,2]) for(const value of ["010","10"])
    records.push({jurisdiction,role,version,value});
let result={pairs:0,truth:0,naiveFP:0,scopedFP:0,scopedFN:0};
for(let i=0;i<records.length;i++) for(let j=0;j<records.length;j++){
 const a=records[i],b=records[j],truth=i===j;
 const naive=Number(a.value)===Number(b.value);
 const scoped=a.jurisdiction===b.jurisdiction&&a.role===b.role&&a.version===b.version&&a.value===b.value;
 result.pairs++;result.truth+=Number(truth);
 result.naiveFP+=Number(naive&&!truth);result.scopedFP+=Number(scoped&&!truth);
 result.scopedFN+=Number(!scoped&&truth);
}
console.log(result);
```
Veygrit還元候補: 通関準備画面で出典・版・法域・権限・判定保留を返す。住所共有許可は当局への法的提出根拠と同一視しない。配送受付・税額確定・申告受理も別状態。製品実装変更なし。
