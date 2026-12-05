# 104. 運用統合 UI のナレッジ循環の修正（2026-12-05）

## 0. 結論

本番の主画面（運用統合 UI、`/`）で操作したナレッジが、サーバに正しく残らない欠陥を 3 本の PR で修正し、
`main`（`ea62ec0`）へマージした。**本番へは配備していない**（本番は `81ee7e6` のまま。配備は所有者の承認が必要）。

| 区分 | 状態（2026-12-05） |
|---|---|
| main | `ea62ec0`（PR #205） |
| 本番 | `81ee7e6`（未配備。以下の欠陥は本番に残っている） |
| Staging | `ea62ec0`（release `20261205T134231-ea62ec0bab00`、health 一致、migrations 46） |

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
- rollback 先: release `20261116T205417-81ee7e662140`（残存）。
- staging DB の「ops 経路で承認済みだが `approver_id` が無い」行は 0 件。**本番の件数は未確認**。

## 3. 確認していないこと

- 本番への配備と、本番の画面での操作。
- Cloudflare Access でログインした後の画面操作（Staging・本番とも）。
- 実 AI の回答（今回の検証は根拠の選定までと、スタブの AI）。
- issue #121（実 Windows 端末と実 AI が必要）。

## 4. 残る課題

| 課題 | 影響 |
|---|---|
| 修正前に ops 経路で承認済みになった行（`approver_id` が NULL）は根拠に含まれない | 本番の件数確認と、再承認か backfill かは所有者の判断（[docs/64](64-kb-approved-provenance.md) §14） |
| 「改訂」を選んだ下書きは、サーバでは別の行になる | 版が引き継がれない |
| （解消: PR #207）`deploy-release.sh` が `--migrate` の付け忘れを止めなかった | 046 を適用せずに配備すると、AI の回答とナレッジ一覧が 500 になる状態だった。現在は切替前に停止する。この分岐の自動テストは無い |
| 一部の既存試験が `audit_log` の行を削除する | 実行順によって監査鎖の試験が失敗し得る（今回 1 回観測。再実行では再現せず） |
| 旧画面はアーカイブ済み KB を「DB で未承認」と表示する | 表示だけ。AI の根拠からは除外される |
| 承認時の索引件数と承認済み一覧はアーカイブ済みを含む。アーカイブの反映ログはサーバに残らない | 表示と反映ログだけ |
| アーカイブの二度押し、差戻し中の画面移動で表示がずれる。差戻し理由は伏せ字にしない（旧画面と同じ） | 再読み込みで一致する |
| 支援セッションの除外と、承認者以外の復元 403 は試験が無い | 回帰を検出できない |

## 5. 本番へ配備する場合

1. 所有者の承認を得る。
2. [docs/101](101-ops-ui-cutover.md) §3-2 の手順で、配備前ダンプ → `deploy-release.sh --migrate` を実行する（migration 046 が必須）。
3. health の `commit`、migrations **46**、承認済みナレッジが根拠に使われることを確認する。

rollback は直前の release への切替。046 の表は残しても旧版に影響しない。旧版へ戻すと、アーカイブ済みの
ナレッジは再び AI の根拠になる。
