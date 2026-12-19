# 世界共通理論の正本索引

理論群ID: TH-TARIFF
担当候補: 関税・通関情報

既存の[README](../../README.md)を研究入口とする（確認時blob SHA: 6acff5ec76602d02ab45cb568c46918e4ed904d0）。以下はREADME記載の参照候補であり、個別の正本確定ではない。

- 操作方法と更新範囲: `docs/CUSTOMS_WORKBENCH.md`
- 自動振り分けの使い方: `docs/HS_CLASSIFICATION_ROUTING.md`
- 11月25日の照合記録: `docs/EU_US_SOURCE_REVIEW_20261125.md`
- 全体の展開台帳: `docs/HS_CLASSIFICATION_ROLLOUT.md`
- 国別の範囲と出典: `docs/HS_CLASSIFICATION_COUNTRIES.md`
- 分類と自動割当: `docs/HS_CLASSIFICATION.md`
- 実装順・起動・接続手順: `docs/CUSTOMS_OPERATIONS.md`
- 仕向地別の実測範囲・実注文の照合・競合との差分: `docs/CUSTOMS_ROLLOUT.md`
- 公開原本の検証記録: `monitoring/operations-verification.json`
- 仕向地別の対応: `docs/WCO_COVERAGE.md`
- 経由貨物の確認: `docs/TRADE_BLOCS_AND_TRANSIT.md`
- 品目別税表マニフェスト: `data/tariffs/manifest.json`

## 管理規約
共通理論は本リポジトリの担当範囲に限定する。独立仮説、国・地域・言語・産業別応用、検証工程を分離する。利用側は理論ID、正本パス、固定コミット、前提、適用範囲、反例、検証結果を記録する。未確定値は未確定とする。既存AS-ID・CI-IDを保持し、他分野の理論は参照する。公式データと理論を区別する。

共通設計: https://github.com/veygrit-sys/Veygrit-Research/blob/main/research-transfer/shared-theory-architecture.md

状態: 索引初期導入。個別理論の照合・証明・移管は未完了。
