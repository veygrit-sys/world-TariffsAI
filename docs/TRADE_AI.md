# 共通通関エンジン rc.31 と15用途の評価計画

[15用途の機械可読台帳](../shared/targets.tsv) ／ [比較結果](HS_BASELINE.json) ／ [学習実験](../shared/train.py) ／ [判定処理](../shared/benchmark.py)

## 30機能群の実装と境界

|番号|処理|実装と運用条件|
|---|---|---|
|01〜05|通常関税・VAT/GST・物品税・追加関税・少額免税|shared/trade_review.py の charge。指定した試算条件で最小通貨単位とベーシスポイントを使用。免税はしきい値未満の通常関税だけ、VAT基礎は課税価格と各税額の合計という試験モデル。国別の課税順序や複合税は個別実装が必要|
|06〜10|EPA・FTA・原産地・証明・関税割当|preference_compare、trade_policy.origin、charge。承認済みの入力規則、HS6、期間、原産国、積送、証明番号、基準の照合。数量枠を比例配賦。協定上の例外・証明書の真贋・割当残の当局確認は担当者が行う|
|11〜15|禁制品・危険物・輸出管理・制裁・輸入許可|trade_policy.assess、screening、src/import-controls.ts。国と輸送方法、品名、HS、名称・別名を確認。近似検索は担当者端末でのみ実行。非該当の断定はしない|
|16〜20|HS・評価額・電子申告・書類・進捗|src/classification-routing.ts、src/customs-plan.ts、customs_cost.estimate、trade_review.preview。経路候補と申告下書き、進捗は配送側の版付き台帳に保存。当局送信・受付は未接続|
|21〜25|為替・DDP/DAP・請求照合・還付・再輸入|customs_world.conversion、customs_reconcile.reconcile、refund、trade_policy.returns。消込や還付実行は外部。申告番号と証拠番号で重複・超過を保留|
|26〜30|取得・変更検出・適用日・履歴監査・影響分析|trade_sync.update、src/source-observations.ts、src/tariff-review.ts、impact。HTMLの取得差分と本文差分を区別。変更規則IDに紐付く案件を抽出。未承認値を税表に昇格させない|

## APIと移行

- Node 24、Python 3.11以上。npm ci、npm run build 後、既存サーバーで POST /v1/trade/review を使用。サービス用キー必須。サーバー間だけで呼び、キーをフロントに含めない。実行プロセスの同時数は4、上限5秒。入力例は {"source":"JP","destination":"US","mode":"postal"}。住所や氏名は不要。候補は EAD、ACE。値不足なら hold。review でも承認不可。
- 税率確定や当局送信の機能はこの経路に持たせない。既存 /v1/customs/plan、/v1/checkout/preview、/v1/worldwide/quote と用途を分ける。CMSの既存見積経路を維持。public版の data/tariffs/manifest.json は空。運用承認済み税率がない場合は照会先のみ。
- Veyseed、VeyExpress、VeyPOSの共通処理は python shared/export_runtime.py WORKSPACE で配布し --check で11ファイルを検証する。書き出しは作業ブランチで差分確認してから反映する。JSのサーバー用クライアントは shared/trade-client.mjs と配布先で同一バイトにする。権限、端末接続、注文原本、進捗、印刷は各サービスが管理。旧版への復旧は実行コードと検証済みの対応版データを一緒に戻す。
- 共通参照表は python shared/join_profiles.py SNAPSHOT BID_ROOT で再生成。国別プロフィール country-stats-v0.1、GeographyBorderID の data/kappa/territories.json と data/lambda/countries.csv を使用。元データのハッシュを記録。250地域のうち住所言語あり63、郵便資料あり165、通貨ヒントあり249。AQ、KP、XKはこの接続の対象外。税関領域は住所言語や通貨から推測しない。自動同期・地理境界による経由地推定は別工程。
- 出典は [GeoNames](https://www.geonames.org/)、[Unicode CLDR](https://cldr.unicode.org/)、[BID](https://github.com/veygrit-sys/GeographyBorderID)、[国別プロフィール生成元](https://github.com/veygrit-sys/AGID-Global-Address-Infrastructure)。利用許諾と再配布条件をデータセット単位で確認する。

## 学習・評価・承認

入力資料の候補は[事前教示回答](https://www.customs.go.jp/searchsv/jitsv001.jsp)、[原産地規則](https://www.customs.go.jp/roo/origin/epa.pdf)、[UPU](https://www.upu.int/en/universal-postal-union/outreach-campaigns/dangerous-goods)、[経産省](https://www.meti.go.jp/policy/anpo/guidance/guidance_set.pdf)、[米国CSL](https://www.trade.gov/consolidated-screening-list)、[英国税率表](https://www.api.gov.uk/hmrc/gov-uk-trade-tariff-api/)。公開と学習許諾は個別に確認する。荷主からの利用許諾がない注文・氏名・原住所・識別子は使用禁止。今回の学習実験は同梱のテスト例と合成データだけを使用。

1. 取得元、原本ハッシュ、適用期間、地域、許諾範囲を台帳化する。二人の審査者が独立にラベルを付け、差異を専門担当が裁定する。未確定例は別の保留評価に残す。
2. 商品系列・同一企業・同一帳票・同一注文を分離し、新しい期間を検証専用に固定する。テストへ正解、税番の埋込み、申告後の情報を混入させない。
3. python shared/train.py TASK INPUT.jsonl YYYY-MM-DD で11用途の比較用モデルを実験する。各行は task、id、day、group、source、features（匿名化済み文字列）、truth、approved、allowed、independent のJSON。日付以降に現れるグループを学習側から除外。完全一致する特徴は拒否。分類は文字TF-IDFとロジスティック回帰、時間はRidge。分類ラベルは再現率・適合率では真偽値、上位3件では文字列。短期の比較用で、自動モデル保存はしない。
4. 残る税額・書類・OCRは実出力を正解と突合。python shared/benchmark.py INPUT.jsonl で15用途を集計。各行は task、id、truth、prediction、source、approved、independent。top3は候補配列、遅延は非負の時間。正解不明を陰性に変換しない。最低件数は再現率では正例数、適合率では陽性判定数。独立承認と分母が不足する場合は候補にしない。
5. 数値は提案した初期目標。全体に加えて国・言語・輸送手段・商品群ごとに確認する。重大な見逃し、誤った特恵、誤請求、自動許可、秘密情報混入が1件でもあれば公開停止。未見例、棄却率、誤警報率、95%信頼区間、旧版比較を審査する。合格後も影響だけを記録する並行運転を経て手動承認。自動公開なし。

### 実験記録

scikit-learn 1.8.0。python shared/benchmark.py で同梱664行、正規化後141説明を5分割し、同じ説明は同一側に固定。上位3候補は品名のみ488/664、属性あり548/664。属性は試験ルールに由来し、独立評価ではない。次は材質・用途・組成の誤答を商品系列別に集め、実際の事前教示と照合する。OCRは英語合成画像1枚をTesseractで確認。遅延と異常値は履歴中央値・P90・MADの基準を用意。実運送の精度は未測定。

npm test、npx tsc --noEmit、python -B -m unittest discover -s shared を実行。Python試験に scikit-learn、ImageMagick、DejaVu Sans、Tesseract英語を使用。Docker実行と本番接続は別途必要。

## 用途別の達成計画

|用途|正解の根拠|学習実験|判断|評価目標・最低分母|改善実験|
|---|---|---|---|---|---|
|商品分類|日本税関の品目分類事前教示、国別分類表、承認済みSKU|商品群とHS版で分割し文字n-gram検索と属性再順位付けを比較|材質と用途が揃えば上位3候補。条件衝突は差戻し|top3 0.97（1000件）|誤った近接税番と多言語の同義商品を追加し国別再評価|
|商品情報補完|公式分類表の属性要件、仕様書、専門家の照会履歴|不足属性を多ラベル化し属性ごとの抽出器を学習|未回答の必須属性だけを質問し推測値を保存しない|recall 0.98（500件）|材質・用途・混率の欠落を個別に注釈し質問数を測る|
|関税計算|税関税率表、施行日、承認済み申告・確定請求|適用候補の順位を学習し整数演算を確定値と突合|税域・日・単位・税番一致時のみ試算。不明は保留|exact 1（1000件）|税率境界、従量税、免税、端数、為替を国別ゴールデンテスト化|
|原産地|協定附属書、原産地事前教示、BOM、製造記録|基準と品目を対応付け、証明不備と積送例外を教師化|WO・CC・CTH・CTSH・RVCを個別評価し証拠不足は保留|precision 0.995（500件）|累積・僅少・証明期限と異なるHS版の反例を追加|
|貿易協定|発効済みEPA・FTA、譲許表、承認済み原産地判定|合法な候補集合内で税額と証明コストの順位を学習|税率と立証費用を比較し特恵候補のみ表示|top3 0.99（500件）|MFNより不利な例と複数協定が競合する経路を追加|
|危険物|UPU危険物情報、利用許諾済みSDS、引受拒否記録|UN番号と商品説明を併用し見逃しの重みを高くする|電池内蔵・単体、輸送手段別の要照会を抽出|recall 0.999（3000件）|電池容量・梱包条件の境界例を航空と郵便で別検証|
|禁制品|仕向国税関の禁止品目、郵便条件表、確認済み差止例|品名の多言語辞書と国・期間別の分類器を組み合わせる|該当候補と根拠を提示し一致なしでも許可しない|recall 0.999（3000件）|別名、否定文、商品セット、国別例外の難例を追加|
|輸出管理|経産省該非資料、許可要件、確認済み用途仕様|用途・性能・需要者の不足を多ラベル分類|規制候補または資料不足なら専門担当へ回す|recall 0.999（3000件）|性能境界、最終用途不明、二重用途の見逃しを監査|
|制裁照合|米国CSL、発行当局の別名・識別子、審査済み同名例|当事者単位で分離し別名ペアと同名別人ペアの距離を校正|近似候補を上位表示し本人性は人が判断|recall 0.999（3000件）|転写と法人略称を増やし誤警報率も測定|
|法改正|官報、税表の新旧版、施行通知、担当者確認済み差分|本文差分を日付・税率・対象変更と体裁変更に分類|影響対象と施行日を提示し承認まで有効版を維持|recall 0.995（1000件）|撤回・遡及・別表のみの修正を検証し受注に再照合|
|書類生成|税関・郵便の項目定義、匿名化した受理・差戻し帳票|必要項目の抽出を学習しテンプレートとスキーマで制約|必須欄の欠落・明細不一致なら出力承認を止める|exact 1（1000件）|複数箱、複数通貨、改版、長い品名で帳票を比較|
|帳票OCR|許諾済み仕入書、原産地証明、合成帳票と正解座標|帳票発行者を分離し傾き・かすれを合成して項目別に学習|金額・税番・数量を抽出し読取不一致は画像照合|exact 0.995（1000件）|多言語と小数点、桁区切り、低解像度を重点再学習|
|通関遅延|許諾済み申告受付・照会・解除時刻、休日|申告時点までの情報で経路別中央値と分位点回帰を比較|時刻差を時間で出し上側分位点超過時に警告|mae_hours 12（1000件）|未解除案件を打切りとして保持し港・繁忙期別に再校正|
|還付候補|関税納付、返品、輸出入許可、還付決定書|候補資格と期限を分類し残高を台帳と突合|同一貨物と納付額を確認し申請候補を提示|precision 0.99（500件）|一部返品・不承認・重複申請・期限超過の例を追加|
|異常検知|匿名化請求訂正、重量・数量・単価、調査済み正常例|同種商品別中央値偏差と外れ値検知を比較|理由を添えて要確認キューへ送り不正と断定しない|precision 0.9（500件）|低額品、無償見本、季節特価の誤検知を優先修正|
