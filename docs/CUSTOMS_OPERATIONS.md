# 加盟店の関税・通関業務と実装順

公式品目表の実測件数、国際HS検索、注文保留の復旧と競合見積もりの照合手順をまとめています。 [通関AIの対応状況](CUSTOMS_ROLLOUT.md)

加盟店の既存注文から、商品分類、税率照会、書類、業者への引渡し、精算後の業務までを扱います。`npm run workbench` を起動し、画面上部の「通関業務」を開くと15工程を操作できます。初期表示は架空の加盟店です。実データを開く場合は、下の起動例で加盟店とデータベースを指定します。

## 作戦と各工程の受入条件

最初に商品・仕向地・原本の版をそろえます。次にカートと税務台帳をつなぎ、その結果を使って出荷審査と通関業者への引渡しを試します。許可・原産地・在庫・還付は同じ証跡を使って再計算し、市場分析では取引記録の利用元を区別します。

| 順 | 加盟店が使える機能 | 今回の実装と商用化時に確認する条件 |
| --- | --- | --- |
| 1 | 国別税番の候補と専門家依頼 | 商品語句・HSの接頭辞で公表細分を検索。専門家への依頼と署名付き回答に税番・国・判断理由・根拠を記録する。専門家の契約と税関の事前教示は別に取得する。 |
| 2 | 出典付き税率 | 日中米の公表原本、EUの共通8桁品目表、英国の品目表・指定品目別措置を取り込む。別の仕向地には既存の署名検証を通った国内税表を追加できる。商品の適用税率は原産地・日付・措置を個別に確認する。 |
| 3 | 改正の影響確認 | 前回と今回の税番行を比較し、登録SKUと未出荷注文を抽出。248仕向地の原本が変わり、税番別の差分を取得できない場合は、その国の対象注文を提示する。初回は比較の基準を保存する。 |
| 4 | 購入前の概算 | 国内税番候補、確認済み評価額、品目・政策の版、原産地・輸入日が一致した通常従価税を最小・最大額で表示する。未確定、従量税、対象外の費用を含む支払総額は既存の見積もり工程で審査する。 |
| 5 | EC接続 | Shopifyの署名付き注文通知、アプリプロキシ経由のカート概算、テーマ用ブロック、eBay Fulfillment APIの注文読込。店舗・販売者の権限設定と実ストア検証が必要。 |
| 6 | VAT・IOSS | 登録申請の業者引渡し、加盟店の確定済み売上・取消から月別・登録別・仕向国別・税率別のEUR申告資料を生成する。他月の訂正は元売上月を残す。申告代行先の受付は別の署名付き応答で記録する。 |
| 7 | 取引相手の継続審査 | 米国統合制裁リストの名称・別名を再取得し、登録済み取引先を再照合する。人による判定をリストの版と当事者情報に結合する。各国固有の全リスト、実質的支配関係は別審査。 |
| 8 | インボイス等の読取 | テキストPDFと画像を識別。文字のないPDFページを画像化してOCRし、書類番号・日付・通貨・合計と認識できた商品行を原本のハッシュに結合する。担当者が原本と照合する。 |
| 9 | 通関業者への申告依頼 | 審査済み注文・書類・申告者参照をまとめ、契約先に送信できる。署名付き受領・差戻し・受付番号を記録する。当局の受付はその当局の証跡を確認する。 |
| 10 | 貨物の事前申告 | 運送種別・最初の入境国・到着予定日・運送書類を別の依頼として審査する。EU向けICS2等の当局別電文への変換と本番送信は接続業者の担当。 |
| 11 | 輸出許可台帳 | 許可の発送国・仕向国、対象品目、期限、通貨に合う使用実績を数量と金額から差し引く。超過する使用は残高を変更せず例外に記録する。 |
| 12 | FTA原産地と仕入先証明 | 部品表と同一協定の仕入先証明を合わせ、登録済みの控除方式の付加価値基準・関税番号の項変更基準を計算する。証明不足時は対象の仕入先に限った依頼を作る。実際の協定の品目別規則、累積・僅少等の例外は別途審査する。 |
| 13 | 関税還付資料 | 輸入ロット、納付額、再輸出実績を直接対応させ、確認済み還付率により申請用資料を作る。同じ再輸出の二重請求を保留する。還付可否と実入金は当局記録で確認する。 |
| 14 | 保税在庫 | 入庫、国内引取、再輸出を倉庫・商品・ロットごとに集計。負の残高を防ぎ、再輸出の配賦額を還付資料へ渡す。倉庫の当局別報告は接続先に合わせる。 |
| 15 | 貿易実績の分析 | UN Comtrade公開統計を報告国・相手国・年・品目・方向で照会する。利用権のある明細では、取引先・商品・通貨別の集計もできる。国別統計から企業名を推定しない。 |

## 動かし方

「仕向地別の対応状況」では全248仕向地を選べます。国別に原本を最後に照合した日時、変更・一部取得失敗・期限超過と、加盟店が検索できる品目表を確認できます。EU加盟国の共通品目表はEU-CNとして表示します。日中米と英国の索引を合わせた当初の対象は31仕向地です。税率の適用可否は商品、原産地、日付、追加措置ごとに確認します。

Python 3.10以降と、リポジトリ指定のNode.jsを使います。税表PDFと画像の読取にはPoppler、OCRにはTesseractと対象言語の辞書を使います。Node.jsの従来の通関APIは従来のコマンドで起動します。

```bash
npm ci --ignore-scripts
npm run workbench
```

加盟店データは非公開の作業領域へ保存します。下記の例は既存のサンプル注文を読み込みます。`--merchant` には実際の入力に結び付いた加盟店を指定します。

```bash
mkdir -p private-evidence
ops=(npm run --silent operations -- --db private-evidence/trade.sqlite --merchant example-merchant)
"${ops[@]}" workbench-import examples/customs-workbench.json
"${ops[@]}" loop --passes 1 --output private-evidence/cycle.json
npm run workbench -- --operations-db private-evidence/trade.sqlite --operations-merchant example-merchant
```

「通関業務」で工程を選び、SKU・注文番号・国コードで絞り込み、個別記録を展開・保存できます。加盟店モードでは確認した業務データJSONを取り込み、全工程を再計算できます。任意の国別追加パックは、従来の署名・審査情報を設定した環境で `refresh SIGNED-CA` のように読み込みます。国・対象日・通常領域に一致する国内税表が必要です。 [追加パックの署名・運用](TARIFF_UPDATE_OPERATIONS.md)

```bash
"${ops[@]}" search JP --code 960910
"${ops[@]}" refresh GB-9609101000
"${ops[@]}" ocr invoice.pdf INV-1 invoice --languages eng --text-output private-evidence/invoice.txt
"${ops[@]}" export vat private-evidence/vat.csv
"${ops[@]}" comtrade 2023 392 842 TOTAL X
```

## 更新と再実行

`loop` は公式監視台帳と原本を取り込み、加盟店内の15工程を順に再評価します。`--passes 0 --interval 21600` で6時間ごとに継続します。`--input FILE` は同じ加盟店の業務記録を各回に取り込みます。`--comtrade 2023,392,842,TOTAL,X` は監視する公開統計系列を指定します。複数系列を指定できます。公開リポジトリでは専用のGitHub Actionsが毎日、公的な取得とサンプルの全15工程を検証し、件数・出典・失敗した取得先を結果に残します。加盟店DBと書類は公開ジョブに送りません。 [公開データ検証履歴](https://github.com/veygrit-sys/world-TariffsAI/actions/workflows/customs-operations.yml)

実データの索引は加盟店側のSQLiteに保存します。初回取得には時間がかかります。新しい原本を検証してから索引を一括置換します。取得失敗時は直近の成功版を保持し、当該原本を使う参考額を保留します。取引先の審査は最新リストの取得が必要です。ループが一部取得失敗で終了すると終了コードは2です。各国の法令の発効と、印刷破線・脚注・複合税・税率欄の解釈は原文で確認します。EUは通常関税領域向けの共通CN8を対象にし、TARIC10桁、各国VAT、領域別の特例は個別に扱います。

## 加盟店データと外部接続

同じSKUを別の仕向地の注文に使うと、既存の国別税番を保持して新しい国の候補を追加します。本番の申告依頼には、取引先の名称・リストの版に対応する有効な審査結果 `cleared` が必要です。`hold` と `blocked` は送信を保留します。発送国・商品の原産国・仕向国・事前申告の最初の入境国について、登録資料の鮮度を確認します。

`python3 -m operations.demo` で15工程に使う**架空の入力例**を出力できます。取込形式は `{"merchant":"加盟店ID","records":[…]}` です。各記録に `kind`、`id`、`revision` を付けます。修正可能なマスターは版を順に増やし、売上・返金・許可使用・在庫移動・証憑等は追加記録で扱います。同一版の再送は1件として扱い、同じ版で異なる内容は一括取込を取り消します。金額は通貨の最小単位の整数、比率は1万分率です。`rate` には品目行の `lineDigest`、仕向地の公式監視台帳の `policyFingerprint`、原産地と適用期間を指定します。文書の原本は加盟店側で管理し、`payloadRef` で接続業者がアクセスできる確認済みの資料を参照します。

- **Shopify**。加盟店ごとに `VEYGRIT_SHOPIFY_SHOP` と `VEYGRIT_SHOPIFY_SECRET` を設定します。`serve --channels-only` をTLS対応の加盟店ゲートウェイの背後で起動します。アプリプロキシの転送先を `/shopify`、ストア側を `/apps/veygrit-customs` に設定し、注文作成・更新・取消の通知先を `/shopify/webhooks/orders` にします。公開用の経路では管理画面を提供しません。カートブロックは `integrations/shopify/extensions/veygrit-customs` にあります。加盟店が管理する商品・バリエーション、発送拠点、通貨、評価額を `product` と `offer` に登録します。注文通知は国コードと商品明細を使い、住所原文を保存しません。 [Shopifyのプロキシ認証](https://shopify.dev/docs/apps/build/online-store/app-proxies/authenticate-app-proxies)・[通知署名](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries)
- **eBay**。販売者のFulfillment読取権限を持つOAuthトークンを `VEYGRIT_EBAY_SANDBOX_TOKEN` または `VEYGRIT_EBAY_TOKEN` に設定し、`ebay ORDER_ID --sandbox` または `ebay ORDER_ID` で取り込みます。購入日からの仮の日付は実申告前に予定輸入日に更新します。 [eBay Fulfillment API](https://developer.ebay.com/api-docs/sell/fulfillment/resources/order/methods/getOrder)
- **通関・税務・専門家・仕入先**。`enqueue customs F-ID --mode test` 等で確認済みの依頼を準備し、返るIDを `deliver ID --mode test` に指定します。種別は `expert`、`registration`、`vat`、`supplier`、`customs`、`security`、`drawback` です。VATの対象は締め済みの `YYYY-MM`、仕入先照会の対象は `BOM-ID/SUPPLIER-ID` です。依頼先ごとに `VEYGRIT_PARTNER_TEST_CUSTOMS_URL` と `VEYGRIT_PARTNER_TEST_CUSTOMS_SECRET` のようにモード・業務を分けます。接続先との電文契約、資格、委任、実地の試験が必要です。
- **応答**。送信データは `{"id":…,"packet":…}` で、`Idempotency-Key` と本文全体に対するHMAC-SHA256の16進 `X-Veygrit-Signature` を付けます。同期応答と `POST /partners/receipts` への後日応答を同じ署名で検証します。応答は `{"id":"一意な応答ID","delivery":"送信ID","mode":"test","status":"received","reference":"業者の参照番号"}` です。`accepted`、`rejected`、照会後の `not_received` も扱います。実際の当局番号は `result.authorityReference` と `result.evidence`、専門家による分類は国・税番・理由・根拠で返します。送信結果が不明なら再送を止め、署名付き未受領回答を確認できた場合に同一IDで再送できます。
- **取引先名と市場データ**。米国のCSLは複数リストをまとめた照会元で、名称一致は審査候補です。国連の統計は集計データを取得します。発荷主・買い手名を含む取引明細は利用権を持つデータに限り加盟店が取り込みます。 [米国商務省のCSL](https://www.trade.gov/consolidated-screening-list)・[UN Comtrade API](https://comtrade.un.org/en/api-docs)

商用接続の完了は、日・中・米の方向別に、実商品の確定税番、同一条件の見積もりと実請求、業者の受領、当局の正式な申告番号、必要な訂正・還付結果を注文へ突合して判定します。公開検証は、原本取得、サンプル注文の計算、読取、接続形式、署名、再実行を確認します。
