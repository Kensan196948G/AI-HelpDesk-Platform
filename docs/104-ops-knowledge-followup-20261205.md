# 104. 運用統合 UI のナレッジ循環の修正（2026-12-05）

## 0. 結論

本番の主画面（運用統合 UI、`/`）で操作したナレッジや状態が、サーバに正しく残らない欠陥を修正し、
2026-12-05 14:55 JST に `2854d62` を、同日 15:54 JST に改訂機能を含む `d5bd91e` を本番へ配備した（いずれも所有者の番号選択による承認）。さらに 16:48 JST にセキュリティ事象の受付の修正を含む `dbbbc2a` を、同じく承認を受けて本番へ配備した（§9）。

| 区分 | 状態（2026-12-05） |
|---|---|
| 本番へ配備した commit | `dbbbc2a`（セキュリティ事象の受付 #215 まで） |
| 本番 | `dbbbc2a`（release `20261205T164841-dbbbc2a2667f`、migrations 47） |
| Staging | `dbbbc2a`（release `20261205T162828-dbbbc2a2667f`、migrations 47） |
| 判定 | CONDITIONAL GO（Access ログイン後の画面は未確認。§3・§4） |

§1〜§2 は最初の 3 本の PR と、その時点の Staging 配備の記録。§5 以降が追加の修正と本番配備。

## 1. 欠陥と修正

| # | 欠陥（本番の主画面） | 修正 | PR / merge | 検証（使い捨て PostgreSQL 16） | Round |
|---|---|---|---|---|---|
| 1 | 承認したナレッジが AI の根拠に一度も使われない（作成者・承認者の id を記録していない）。自己承認・チェックリストなしの公開・伏せ字なし保存も可能だった | ops 経路を旧画面の経路と同じ条件へ（[docs/64](64-kb-approved-provenance.md) §14） | #203 / `4976991` | 新規 8 件が修正前に失敗。124 files / 2240 tests | 1 |
| 2 | 下書きの保存・承認申請・差戻し理由が再読み込みで失われる | `PUT /api/ops/knowledge/:id`、`POST …/return` | #204 / `313a4ac` | 新規 8 件が修正前に失敗。125 files / 2250 tests | 2（独立レビュー指摘 medium 1・low 3 を反映） |
| 3 | アーカイブが画面だけで、AI は根拠にし続ける | `knowledge_archives`（migration 046）と `POST …/archive`（[docs/64](64-kb-approved-provenance.md) §15） | #205 / `ea62ec0` | 新規 3 件が修正前に失敗。126 files / 2254 tests | 1 |

各 PR で `typecheck` / `lint` / `build` / `scan-secrets` に合格し、CI `verify` が success、別コンテキストの
AI レビュー（pr-verifier）が critical 0・high 0 だった。画面の変更はサーバ接続用のブリッジ部だけで、DOM・CSS は変えていない。
実ブラウザの確認はローカル認証（`AUTH_MODE=local`）と合成データで行い、console error は 0 件だった。

## 2. Staging 配備

2026-12-05 13:42 JST に `ea62ec0` を配備した（main CI success の後）。

- 事前: staging DB（`127.0.0.1:5437/ai_helpdesk_stg`。本番とは別）のダンプ `ai_helpdesk_stg-20261205-133830.dump` を取得。配備前は `81ee7e6`・migrations 45。
- 配備: `deploy-release.sh --unit-template … --migrate`。`046_knowledge_archives.sql` を適用。
- 確認: health `commit=ea62ec0` / `db=ok`、`ops-readiness` 合格、migrations 46、`knowledge_archives` あり、承認済みナレッジ 9 件（配備前と同数）、
  未認証の `GET /api/ops/knowledge` と `POST …/archive` は 401、`NRestarts=0`、healthcheck 成功、配備後ログに level 50 以上・5xx なし。
- rollback 先（この時点）: release `20261116T205417-81ee7e662140`。同日 14:53 の再配備で世代整理により削除された（§5）。
- staging DB の「ops 経路で承認済みだが `approver_id` が無い」行は 0 件。本番の件数は後で確認した（§5、0 件）。

## 3. 確認していないこと

- Cloudflare Access でログインした後の画面操作（Staging・本番とも。docs/101 §4 の D-6・D-7・D-10 を含む）。
- 実 AI の回答（検証は根拠の選定までと、スタブの AI）。
- issue #121（実 Windows 端末と実 AI が必要）。
- 接続中のリモートセッションがある状態の緊急停止と設定保存、引継ぎの HTTP 失敗、サーバに無い下書きの操作（コード上の確認のみ）。

## 4. 残る課題

| 課題 | 影響 |
|---|---|
| 緊急停止はサーバで強制されない | 停止にしても接続中のリモートセッションは切断されない |
| セキュリティ事象の初動手順の本文はサーバに保存されない。引継ぎ後の追加質問は AI を呼ぶ | 区分・状態・引継ぎの記録は残る（§9） |
| ログアウトしても Cloudflare Access のセッションは終わらない | 認証方式の変更になるため承認が必要 |
| 「PC 情報を破棄」はサーバのデータを消さない。疑似のリモート／台帳機能がある | 画面仕様の判断が必要 |
| AI で解決したか、試した手順、引継ぎメモ、PC 情報の同意は保存されない | 一部はスキーマ追加が必要 |
| 改訂機能に残る点（PR #212 のレビュー指摘、low） | 画面の比較表示は「v2.1」だがサーバは v3.0。対象の KB には現在の版の承認記録が直接付かず、`report-state-kb-provenance.mjs` の集計に影響する。下書き中に対象の版が進むと、差戻しまで承認できない。直前の版へ戻す操作は無い |
| `scripts/verify/` の手動スクリプト 2 本が `audit_log` の行を削除する | 実行すると監査鎖の検証が壊れ得る |
| 旧画面はアーカイブ済み KB を「DB で未承認」と表示する | 表示だけ。AI の根拠からは除外される |
| 承認時の索引件数と承認済み一覧はアーカイブ済みを含む。アーカイブの反映ログはサーバに残らない | 表示と反映ログだけ |
| 差戻し中の画面移動で表示がずれる。差戻し理由は伏せ字にしない（旧画面と同じ） | 再読み込みで一致する |
| 下書きは作成の保存が返るまで操作できない。監査担当は画面から緊急停止を解除できない | PR #208 のレビュー指摘（low） |
| 追加テストの後片付けと配備テストのスタブに弱い点がある | PR #210 のレビュー指摘（low） |
| PDF 生成の試験が CI で 1 回失敗した（再実行で合格、原因未特定） | 再発すると CI が不安定になる |

## 5. 追加の修正（総点検と配備の安全策）

| 内容 | PR / merge |
|---|---|
| 切替前に未適用の migration を確認して停止する（`--migrate` の付け忘れ対策。付け忘れると AI の回答、旧画面と ops のナレッジ一覧が失敗していた） | #207 / `66a3166` |
| 緊急停止の解除、検索の例外、画面だけの成功表示、二度押しなど（[docs/100](100-ops-console-migration.md)「保存漏れの総点検」） | #208 / `2854d62` |
| 祖先ディレクトリの更新で runtime inventory が誤って失敗する | #209 / `abe98e0` |
| テストが監査ログを削除しないようにし、復元の 403・アーカイブ済み KB の除外・配備の停止分岐の試験を追加 | #210 / `bae7c3a` |
| 配備の世代整理が `--keep` を守らず、`current` と直前以外を削除していた（今回の配備で本番 1 世代、Staging 1 世代が削除された） | #211 / `f733a89` |

問 3（本番の件数確認）: 修正前に ops 経路で承認済みになり `approver_id` が無い行は本番で **0 件**。データの対応は不要。

## 6. 本番配備の記録

- 事前: ダンプ `ai_helpdesk_preview-20261205-145453.dump`（287,671 bytes、`pg_restore --list` で読めることを確認）。配備前は `81ee7e6`・migrations 45。
- 配備: Staging で確認した commit と `origin/main` が一致することを確かめ、docs/101 §3-2 の手順で実行。`046_knowledge_archives.sql` を適用。
- 確認: health `commit=2854d62` / `db=ok`、`ops-readiness` exit 0、未認証 401、公開 URL は 302、`NRestarts=0`、配備後ログに level 50 以上・5xx なし、
  migrations 46、承認済みナレッジ 9 件（配備前と同数）、配備物に二度押し対策あり。
- rollback 先: release `20261116T210454-81ee7e662140`（残存）。046 の表は残してよい。ただし旧版は表を読まないため、
  配備後にアーカイブしたナレッジは AI の根拠に戻る。

## 7. 改訂機能の Staging 配備（2026-12-05 15:39 JST）

- main CI success（run 47489751392）の後、`d5bd91e` を配備し、`047_knowledge_revisions.sql` を適用。
- 事前に staging DB のバックアップを取得。確認: health `commit=d5bd91e` / `db=ok`、`ops-readiness` exit 0、未認証 401、公開 URL 302、`NRestarts=0`、
  配備後ログに level 50 以上・5xx なし、migrations 47。
- 世代整理の修正（#211）後の配備で、release は 3 世代残った。
- Access ログイン後の画面で改訂を操作する確認は未実施。操作の確認はローカル認証と合成データの実ブラウザで行った。

## 8. 改訂機能の本番配備と自動バックアップの有効化（2026-12-05 15:54 JST）

所有者の番号選択（改訂機能の本番配備＝1、自動バックアップの有効化＝1）に基づく。

- 事前ダンプ `ai_helpdesk_preview-20261205-155417.dump`（289,201 bytes、TABLE DATA 42）。
- `d5bd91e39b203fe70d3c249439cee018170db496` を配備し、`047_knowledge_revisions.sql` を適用。release `20261205T155418-d5bd91e39b20`。
- 確認: health、`ops-readiness` exit 0、未認証 401、公開 URL 302、`NRestarts=0`、配備後ログに level 50 以上・5xx なし、migrations 47、承認済みナレッジ 9 件。
- 戻し先 `20261205T145505-2854d627dae3`。旧版は `knowledge_revisions` を読まないため、戻した場合、適用済みの改訂下書きが下書きとして表示される。それを申請・承認しないこと。
- `ai-helpdesk-backup.timer` を `enable --now`（unit は入れ替えていない）。直後の実行は `Result=success`、ダンプ `ai_helpdesk_preview-20261205-155444.dump`（291,443 bytes）。次回は 2026-12-06 02:30 台。ダンプからの復元は未試行。

## 9. セキュリティ事象の受付の修正（2026-12-05）

- 事象: サーバ配信の画面では、AI の呼び出しを受け持つブリッジが元の分岐より先に処理するため、「不審なメールを開いてしまった」を受け付けても AI 対応中・分類「その他」のままで、初動手順が出なかった（実ブラウザで再現）。
- 修正: 受付で `security: true` を送り、サーバが分類・赤信号・引継ぎ済みを保存する。画面は元の分岐を実行する。migration なし。
- 確認（ローカル認証・合成データ）: 実ブラウザで検知表示・初動手順・引継ぎ表示、再読み込み後の SecOps と対応キューへの掲載、通常の受付が AI 経路のままであること。API の試験を 1 件追加し、全 2277 件合格。
- PR #215 / `dbbbc2a`。16:28 JST に Staging へ配備（release `20261205T162828-dbbbc2a2667f`、health・readiness・未認証 401・公開 URL 302・`NRestarts=0` を確認）。Access ログイン後の操作は未確認。
- 16:48 JST に所有者の承認（番号選択 1）で本番へ配備（release `20261205T164841-dbbbc2a2667f`、migration なし）。事前ダンプ `ai_helpdesk_preview-20261205-164835.dump`（291,440 bytes、TABLE DATA 43）。health・readiness・未認証 401・公開 URL 302・配備後ログに level 50 以上と 5xx なし・`NRestarts=0`・承認済みナレッジ 9 件を確認。戻し先 `20261205T155418-d5bd91e39b20`（戻すとこの修正だけが無くなる）。Access ログイン後の操作は未確認。
- 残る点（PR #215 のレビュー指摘、low）: 受付直後の画面の会話は引継ぎの行が初動手順の前後に 2 回出る（保存は 1 件）。再読み込み後は「被害の可能性」の事象も「疑い」と表示する。受付直後に担当者が対応を開始すると、遅れて届く画面の引継ぎ保存が状態を「引継ぎ」へ戻し得る。

## 10. トンネル監視タイマーの有効化（2026-12-05 17:06 JST）

- 本番配備後の確認で `ai-helpdesk-tunnel-watch.timer` が disabled / inactive だった（11-16 の記録では 5 分ごとに実行。[docs/103](103-release-recheck-20261116.md)）。
- 所有者の承認（番号選択 1）で `enable --now`。unit はリポジトリと同一で、入れ替えていない。
- 確認: 送信しない判定（`--dry-run`）と直後の実行はいずれも `ok (failures=0 window=10min)`、`Result=success`、次回は 5 分後。失敗時のメール送信は試していない。
- 無効になった時期と原因は調べていない。止まっていても通知は出ない。
- 戻すとき: `systemctl --user disable --now ai-helpdesk-tunnel-watch.timer`。

