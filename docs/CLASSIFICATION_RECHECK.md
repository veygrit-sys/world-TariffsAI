# 分類根拠の再確認

既存の6時間監視が `scripts/country-coverage-csv.ts` を呼ぶたびに、GitHub Actions の実行概要へ再確認対象を追記する。CSVと商用カタログは従来の版を使い、調査した新版の候補件数を別に示す。監視の実行時刻と法令の適用日、カタログで照合を許す期間を区別する。

## 現在の確認対象を取得する

リポジトリのルートで実行する。監視ブランチのコミットを固定し、作業用ディレクトリに観測台帳を取り出す。

```bash
git fetch origin official-source-watch
watch_commit=$(git rev-parse FETCH_HEAD)
work=$(mktemp -d)
git show "$watch_commit:monitoring/observations.json" > "$work/observations.json"
node scripts/classification-recheck.ts --observations "$work/observations.json" > "$work/baseline.json"
node scripts/classification-recheck.ts --observations "$work/observations.json" --candidate > "$work/review.json"
node --test tests/classification-recheck.test.ts tests/world-profile-coverage.test.ts
```

- 判定日は日本時間。検証用に `--date YYYY-MM-DD` を指定できる。照合日は各出典の `reviewBy` と `effectiveThrough` の早い方を含む。7・3・1日前と当日を記録し、実行が遅れた場合も次の期間に入るまで一覧に残す。
- `queue` は必要な出典群別の再確認順。期限を優先し、同じ緊急度ではルール数を固有資料URL数で割った値、次いで変更観測国数で並べる。各ルールを1回だけ数え、複数出典を要するルールは一つでも不足すると保留する。出典に依存する候補数は実際の採用数を保証しない。
- 国単位の原本変更は再調査のきっかけ。分類根拠の変更や承認は推定しない。`observations.recovery` では一時障害だけを再試行候補に分類し、アクセス拒否、内容種別不一致、転送先変更などは資料確認へ送る。再試行の実行は既存の監視が管理する。
- `added` と `removed` は基準版に対するルールIDの比較。出典の変更時には対象国、適用期間、商品条件、HS版を原典と照合する。確認したIDだけに個別期限を設定し、代表品目の一致・矛盾例、期限境界、依存先欠落を再生する。未知の版・審査案と異なるカタログでは候補の出力を止める。

## 2026年12月21日分の実測

監視ブランチ `c2b25296f8bfc96c3afe0cb84694b3d1d1477edb` の観測台帳では248地域中、登録資料一式198、一部36、失敗14。50地域の再調査方針は一時障害36、資料確認14。監視のCSVは追加前とバイト一致。日別の再現には上記の `watch_commit` をこのコミットに固定し、照合日は `--date 2026-12-21` とする。

元の271出典の内部期限は12月18日。19日から664件の照合を保留した。[再審査記録](../monitoring/classification-review-20261221.json)で対象9出典の公式資料と地域を照合した。EU加盟27か国の一覧は[欧州連合](https://european-union.europa.eu/principles-countries-history/eu-countries_en)も参照した。12月19〜20日の空白期間を遡及補完しない。

| 対象 | 参照候補 | 必要な根拠 |
|---|---:|---|
| EU加盟27か国 | 54 | 皿とクッション外袋の分類規則。後者は附属書にある外袋の仕上げ、縁、環の位置、ファスナー、ベルトも確認 |
| 関税領域・関税同盟の10地域 | 20 | 同じ規則に加え地域別資料、関税法典または協定 |
| UEMOA 8か国 | 24 | 共通品目表とWCOのHS版・加盟国資料。コーヒー豆の焙煎と脱カフェインの別を照合 |

調査版は45地域98件を照合でき、262出典と566件は保留。98正例と98矛盾例を確認した。12月30日の期限を過ぎると未更新時の候補は80件になる。これはHS6の参考候補で、個別の税番・税率・輸入許可・発送の承認は付与しない。

## 新版の確認と切り戻し

```bash
node scripts/classification-recheck.ts --observations "$work/observations.json" --export-candidate "$work/candidate.json" > "$work/diff.json"
```

当日だけ新規パスへ書き出す。基準版は不変。作成したファイルは隔離した確認環境の `VEYGRIT_CLASSIFICATION_CATALOG` に設定して照合できる。運用者が変更を審査し、記録した版と対象商品の再確認を終えるまで、本番には適用しない。旧版の承認を新版へ転用しない。戻すときは旧版の設定と確認記録を復元し、期限切れ資料を引き続き保留する。[既存の承認と取消](HS_CLASSIFICATION.md)に従う。
