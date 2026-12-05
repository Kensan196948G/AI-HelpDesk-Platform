# 101. 運用統合 UI（/ops）の配備・切替・ロールバック手順（2026-11-11）

## 0. この文書の位置づけ

[docs/100](100-ops-console-migration.md) で段階移植した運用統合 UI を **Staging → 本番**へ配備し、必要なら `/` を新 UI に切り替えるための手順書。

**2026-11-11 に Staging → 本番へ配備し、`/` を新 UI へ切り替え済み**（実測は §8）。この文書は実施手順と実施記録を兼ねる。

## 1. 配備対象（実測）

| 項目 | 値 |
|---|---|
| commit | `1e2607c`（実配備。機能実装は `90b733d`、その後に手順書を追加した docs コミット） |
| 本番の稼働中 release（配備前） | `releases/20261111T144004-4ce1c7d79611`（commit `4ce1c7d`） |
| 変更規模 | `4ce1c7d..90b733d` = 31 files / +6,103 −15 |
| 新規 migration | **038〜045 の 8 本** |
| 設定変更 | 配備時は不要。`/` 切替時のみ `OPS_UI_PRIMARY=true` を追加（§5、2026-11-11 実施済み） |

### 新規 migration（本番 DB へ適用される）

| # | 内容 | 種別 |
|---|---|---|
| 038 | `ops_tickets`（受付チケット） | 新規テーブル |
| 039 | `ops_tickets` に担当・原因・手順・所要を追加 | 列追加 |
| 040 | `knowledge` に `author_email` / `approver_email` / `category` を追加、`author_id` を NULL 可 | **既存テーブル**の変更（後述） |
| 041 | `ops_skills` / `ops_reflect`（Skills 反映） | 新規テーブル＋初期 7 行 |
| 042 | `ops_estop`（緊急停止のサーバ保存） | 新規テーブル＋1 行 |
| 043 | `ops_settings`（システム設定） | 新規テーブル |
| 044 | `ops_ticket_messages`（会話ログ） | 新規テーブル |
| 045 | `ops_tickets.pc_info` | 列追加 |

## 2. 配備前の実測（2026-11-11 19:58 JST・読み取りのみ）

| 確認 | 結果 |
|---|---|
| 本番 health | `commit=4ce1c7d` / `db=ok` / `ok=true`（127.0.0.1:18950、proxy secret 経由） |
| 本番 release | `releases/20261111T144004-4ce1c7d79611` |
| 本番 migrations | **37 件適用済み、最新 `037_knowledge_review_binding.sql`** |
| 038 以降 | **0 件（未適用）** |
| ops 系テーブル | **0 件（未作成）** |
| Staging | commit `4ce1c7d`（本番と同一 release 系列）で稼働 |

> 実配備は 2026-11-11 20:09（本番）/ 20:13（Staging）に commit `1e2607c` で実施。上の表は 19:58 時点の配備前記録。

## 3. 配備手順（Staging → 本番）

### 3-1. Staging

```bash
MAIN=/home/kensan/Projects/Mirai-Admin-Platform/AI-HelpDesk-Platform
REF=$(git -C "$MAIN" rev-parse HEAD)

# 事前（read-only）
curl -sS --noproxy '*' http://127.0.0.1:18952/api/health
readlink -f /home/kensan/ai-helpdesk-stg/current

# 配備（DB 変更があるため --migrate を付ける）
# env-file は unit と同じ stg-api.conf。current/release.env は DATABASE_URL を含まない。
bash "$MAIN/scripts/deploy-release.sh" \
  --repo "$MAIN" --ref "$REF" \
  --root /home/kensan/ai-helpdesk-stg \
  --env-file /home/kensan/.config/ai-helpdesk/stg-api.conf \
  --unit ai-helpdesk-stg-api --health-port 18952 \
  --unit-template "$MAIN/ops/systemd/ai-helpdesk-stg-api.service" \
  --migrate
```

> **2026-11-11 の実障害**: `current/release.env` を渡すと、build 後の migrate で
> `DATABASE_URL が設定されていません` となり current 切替前に停止する（旧 release のまま稼働継続）。
> `current/release.env` は deploy が生成する `COMMIT_SHA` / `RELEASE_ID` / `RELEASE_BUILT_AT` のみで、
> `DATABASE_URL` / `SESSION_SECRET` を含まない。正しくは unit の `EnvironmentFile` と同じ
> `stg-api.conf`。`--unit-template` を付けると build 前に `DATABASE_URL` / `SESSION_SECRET` を
> 検査するガードが効く（`--unit-template` なしでも `--migrate` / `--seed` 時は
> `deploy-release.sh` が `DATABASE_URL` を事前検査する）。

### 3-2. 本番

```bash
# 事前: 配備前ダンプを取得し、health・current を確認
# backup-db.sh は一時ファイルへ取得し、pg_restore --list で読めたものだけを正式名へ移す。
systemctl --user start ai-helpdesk-backup.service
ls -lt /home/kensan/backups/ai-helpdesk | head -3
curl -sS --noproxy '*' http://127.0.0.1:18950/api/health
readlink -f /home/kensan/ai-helpdesk-prod/current

# 配備（unit テンプレート＋--migrate。restart 失敗時は自動 rollback）
bash "$MAIN/scripts/deploy-release.sh" \
  --repo "$MAIN" --ref "$REF" \
  --root /home/kensan/ai-helpdesk-prod \
  --env-file /home/kensan/.config/ai-helpdesk/api.conf \
  --unit ai-helpdesk-prod-api --health-port 18950 \
  --unit-template "$MAIN/ops/systemd/ai-helpdesk-prod-api.service" \
  --migrate
```

- `--seed` は**渡さない**（本番データを入れない）。
- 2026-12-05 以降、`deploy-release.sh` は切替前に未適用の migration を確認し、あれば `current` を変えずに停止する
  （`scripts/check-migrations.mjs`。読み取りのみ）。そのため `--env-file` の `DATABASE_URL` は常に必須。
- `--unit-template` 使用時は `--env-file` に `DATABASE_URL` / `SESSION_SECRET` が必須（PR #169 のガード）。
- 秘密値は argv・ログ・証跡に出さない（runbook §0-1）。

## 4. 配備後の確認（各環境）

| # | 確認 | 期待 |
|---|---|---|
| D-1 | `/api/health` の `commit` | `1e2607c` と一致 |
| D-2 | 本番 migrations | 45 件（038〜045 を含む） |
| D-3 | ops 系 6 テーブル | 作成済み（`ops_tickets` / `ops_skills` / `ops_reflect` / `ops_estop` / `ops_settings` / `ops_ticket_messages`） |
| D-4 | `/` の表示 | 配備直後は旧 UI（`OPS_UI_PRIMARY=false`）。**2026-11-11 の切替後は新 UI**で、`/legacy` が旧 UI |
| D-5 | `/legacy` | 旧 UI が 200 |
| D-6 | `/ops`（Access ログイン後） | 新 UI が表示・12 メニュー・移行バナー |
| D-7 | `/ops` の実データ | ⑦KB 件数・Skills 7 カテゴリ・設定値・監査件数が DB と一致 |
| D-8 | 受付→AI（1 件） | `OPS-####` が作成され、`/api/ops/tickets` に出る。会話 `sys/user/ai` が残る |
| D-9 | ③担当開始→④解決 | `resolved` と原因・手順が DB に残る（テスト案件は削除またはクローズ） |
| D-10 | 監査鎖 | `/ops/status` の `audit.ok` が true（既知の乖離のみ許容） |
| D-11 | 旧 UI の主要操作 | 相談受付・引継ぎ・承認が従来どおり（退行がない） |

## 5. `/` の切替（2026-11-11 実施済み）

```bash
# 本番 api.conf に追記（秘密ではない）
OPS_UI_PRIMARY=true

# 再起動のみ（release の切替は不要）
systemctl --user restart ai-helpdesk-prod-api
```

> 2026-11-11 20:09 に本番 `api.conf` へ `OPS_UI_PRIMARY=true` を追記し、
> `ai-helpdesk-prod-api` を再起動して実施済み。設定のバックアップは
> `~/.config/ai-helpdesk/api.conf.bak-20261111-200932`。

切替後の確認:

- `/` が新 UI（12 メニュー）、`/legacy` が旧 UI。
- 旧 UI のブックマークは `/legacy` で引き続き動く。

### ロールバック

```bash
# 1) 設定を戻す（1 行）
sed -i 's/^OPS_UI_PRIMARY=true/OPS_UI_PRIMARY=false/' /home/kensan/.config/ai-helpdesk/api.conf
systemctl --user restart ai-helpdesk-prod-api

# 2) 配備自体を戻す場合（DB は 038〜045 適用済みのままで問題ない）
sudo -u kensan bash -c 'ln -sfn releases/20261111T144004-4ce1c7d79611 /home/kensan/ai-helpdesk-prod/current'
systemctl --user restart ai-helpdesk-prod-api
```

- **DB のロールバックは行わない**。038〜045 は新規テーブルと列追加のみで、旧 UI はこれらを読まない。040 の `author_id` NULL 可も旧 UI の書き込み経路は常に値を入れるため退行しない。
- 逆に 040 を取り消すと新 UI の下書きが壊れるため、**列は残す**のが正しい。

## 6. リスクと対策

| リスク | 対策 |
|---|---|
| 040 による `knowledge.author_id` の NULL 許容 | 旧 UI は常に author_id を設定する。新 UI の下書きは `author_email` で識別。**削除しない** |
| 既存 UI の退行 | 配備後 D-4〜D-6・D-11 を確認。**切替後は `/legacy` が旧 UI** |
| 新 UI の未知の不具合 | 切替後は `/` が新 UI。ロールバックは §5 の設定1行＋restart（release はそのまま） |
| 緊急停止の二重管理 | 新 UI はサーバ 1 行（`ops_estop`）、旧 UI は従来どおり画面ローカル。**切替時に新 UI へ寄せる**（§7） |
| 秘密・PII | 台帳 API は IP/シリアルを返さない。リモートセッションはマスクしたメールのみ。設定に秘密を置かない |

## 7. 切替時に残る差（受容か移植かの判断が必要）

| 項目 | 現状 |
|---|---|
| リモート対応の**端末特定・RSP 接続・強制切断** | 旧 UI（`/legacy`）でのみ可能 |
| **端末診断・修復の自動化** | 未実装（新 UI はブラウザ実測の事実表示のみ） |
| フォルダアクセス・サポートセッション | **旧 UI だけの機能**（添付の 14 画面に含まれない） |
| 緊急停止 | 新 UI はサーバ保存、旧 UI はローカル。切替後は新 UI を正とする |

> 2026-11-11 の `/` 切替後、上記の旧UI専用機能は `/legacy` を開かないと使えない。
> 利用者への周知（ブックマーク・導線）が必要。

## 8. 実施記録（実施時に追記）

| 日時 | 環境 | release / commit | 結果 | 備考 |
|---|---|---|---|---|
| 2026-11-11 20:08 | Staging | （失敗） | 失敗 | `--env-file` に `current/release.env` を指定し、migrate で `DATABASE_URL` 不在。current 切替前に停止し、旧 `4ce1c7d` のまま稼働継続 |
| 2026-11-11 20:09 | 本番 | `20261111T200910-1e2607ca7d71` | 成功 | migrations 45（038〜045）、health `commit=1e2607c` / `db=ok`。`OPS_UI_PRIMARY=true` で `/` を新UIへ切替 |
| 2026-11-11 20:13 | Staging | `20261111T201339-1e2607ca7d71` | 成功（再実行） | `stg-api.conf` + `--unit-template` で再配備。migrations 45、health `commit=1e2607c`、stg healthcheck ok |
| 2026-11-11 22:47 | Staging | `20261111T224719-62ee854e1060` | 稼働中（2026-11-13 観測） | PR #191。新規 migration なし。unit 起動 22:47:35。配備時のログではなく事後観測からの記録（[docs/102](102-release-prep-20261113.md) §1） |
| 2026-11-11 22:48 | 本番 | `20261111T224744-62ee854e1060` | 稼働中（2026-11-13 観測） | 同上。unit 起動 22:48:00、`NRestarts=0`。直前ダンプ `ai_helpdesk_preview-20261111-224710.dump`（283,777 bytes） |
| 2026-11-16 19:29 | Staging | `20261116T192926-ba8d092ce5e6` | 成功 | PR #194（受入指摘の修正）。`--migrate` は 45 件すべて skip（スキーマ変更なし）。health `commit=ba8d092` / `db=ok`、ops-readiness exit 0、healthcheck success。[docs/103](103-release-recheck-20261116.md) |
| 2026-11-16 20:07 | 本番 | `20261116T200711-ba8d092ce5e6` | 成功 | 所有者の承認（選択 1）。`--migrate` は 45 件 skip。health `commit=ba8d092` / `db=ok`、readiness exit 0、level=50 0・5xx 0、`NRestarts=0`。事前ダンプ `ai_helpdesk_preview-20261116-200702.dump`（283,779 B）。ロールバック先 `20261111T224744-62ee854e1060` は残存 |
| 2026-11-16 20:54 | Staging | `20261116T205417-81ee7e662140` | 成功 | PR #198（ナビ下部の保存先注記をサーバ保存の実態へ）。`--migrate` は 45 件 skip。health `commit=81ee7e6` / `db=ok`、配備物に新文言あり・旧文言なし。本番は同日 21:05 に同 commit へ配備（次行） |
| 2026-11-16 21:05 | 本番 | `20261116T210454-81ee7e662140` | 成功 | 所有者の承認（選択 1）。`--migrate` は 45 件 skip。health `commit=81ee7e6` / `db=ok`、readiness exit 0、level=50 0・5xx 0、`NRestarts=0`。配備物に新文言あり・旧文言なし。事前ダンプ `ai_helpdesk_preview-20261116-210446.dump`（285,979 B）。ロールバック先 `20261116T200711-ba8d092ce5e6` は残存 |
| 2026-12-05 14:53 | Staging | `20261205T145318-2854d627dae3` | 成功 | PR #207〜#210。migrations 46（046 は同日 13:42 の `ea62ec0` で適用済み）。health `commit=2854d62` / `db=ok`、readiness exit 0 |
| 2026-12-05 14:55 | 本番 | `20261205T145505-2854d627dae3` | 成功 | 所有者の承認。046 を適用（migrations 46）。readiness exit 0、level=50 0・5xx 0、`NRestarts=0`。事前ダンプ `ai_helpdesk_preview-20261205-145453.dump`。戻し先 `20261116T210454-81ee7e662140`。戻すと旧版は `knowledge_archives` を読まず、アーカイブ済みナレッジが AI の根拠に戻る（[docs/104](104-ops-knowledge-followup-20261205.md) §6） |
| 2026-12-05 15:39 | Staging | `20261205T153948-d5bd91e39b20` | 成功 | PR #211・#212・#213。047 を適用（migrations 47）。readiness exit 0。本番は `2854d62` のまま |
| 2026-12-05 15:54 | 本番 | `20261205T155418-d5bd91e39b20` | 成功 | 所有者の承認。047 を適用（migrations 47）。readiness exit 0、未認証 401、`NRestarts=0`。事前ダンプ `ai_helpdesk_preview-20261205-155417.dump`。戻し先 `20261205T145505-2854d627dae3`（注意点は [docs/104](104-ops-knowledge-followup-20261205.md) §8） |
| 2026-12-05 16:28 | Staging | `20261205T162828-dbbbc2a2667f` | 成功 | PR #214・#215（セキュリティ事象の受付）。新規 migration なし。health `commit=dbbbc2a` / `db=ok`、readiness exit 0、未認証 401、公開 URL 302、`NRestarts=0`。本番は `d5bd91e` のまま |
| 2026-12-05 16:48 | 本番 | `20261205T164841-dbbbc2a2667f` | 成功 | 所有者の承認（選択 1）。PR #214・#215。新規 migration なし（47）。health `commit=dbbbc2a` / `db=ok`、readiness exit 0、未認証 401、公開 URL 302、level 50 以上・5xx 0、`NRestarts=0`。事前ダンプ `ai_helpdesk_preview-20261205-164835.dump`。戻し先 `20261205T155418-d5bd91e39b20` |
| 2026-12-05 17:37 | Staging | `20261205T173711-8a76012eac02` | 成功 | PR #216〜#219（遅れて届く引継ぎの対策）。新規 migration なし。health `commit=8a76012` / `db=ok`、readiness exit 0、未認証 401、公開 URL 302、level 50 以上・5xx 0、`NRestarts=0`。本番は `dbbbc2a` のまま |
| 2026-12-05 17:49 | 本番 | `20261205T174905-8a76012eac02` | 成功 | 所有者の承認（選択 1）。PR #219（遅れて届く引継ぎの対策。#216〜#218 は文書のみ）。新規 migration なし（47）。health `commit=8a76012` / `db=ok`、readiness exit 0、未認証 401、公開 URL 302、level 50 以上・5xx 0、`NRestarts=0`。事前ダンプ `ai_helpdesk_preview-20261205-174856.dump`。戻し先 `20261205T164841-dbbbc2a2667f` |
| 2026-12-05 18:59 | Staging | `20261205T185953-d5ff27a75f96` | 成功 | PR #220〜#222（#220・#221 は文書、#222 は緊急停止のサーバ側の強制）。新規 migration なし（47）。readiness exit 0（`commit=d5ff27a`）、未認証 401（停止の切り替えを含む）、公開 URL 302、level 50 以上・5xx 0、`NRestarts=0`。配備の前後で `ops_estop` は停止していない。事前ダンプ `ai_helpdesk_stg-20261205-185953.dump`。本番は `8a76012` のまま |
| 2026-12-05 19:16 | 本番 | `20261205T191613-d5ff27a75f96` | 成功 | 所有者の承認（選択 1）。PR #220〜#222（#220・#221 は文書、#222 は緊急停止のサーバ側の強制）。新規 migration なし（47）。readiness exit 0（`commit=d5ff27a`）、未認証 401（停止の切り替えを含む）、公開 URL 302、level 50 以上・5xx 0、`NRestarts=0`。配備の前後で `ops_estop` は停止していない。事前ダンプ `ai_helpdesk_preview-20261205-191603.dump`。戻し先 `20261205T174905-8a76012eac02` |
| 2026-12-05 20:01 | Staging | `20261205T200120-bdefcecd5a34` | 成功 | PR #223〜#225（#223・#224 は文書、#225 は PC情報の破棄のサーバ反映）。新規 migration なし（47）。readiness exit 0（`commit=bdefcec`）、未認証の削除 401、公開 URL 302、level 50 以上・5xx 0、`NRestarts=0`。事前ダンプ `ai_helpdesk_stg-20261205-200120.dump`。戻し先 `20261205T185953-d5ff27a75f96`。本番は `d5ff27a` のまま |
| 2026-12-05 20:14 | 本番 | `20261205T201454-bdefcecd5a34` | 成功 | 所有者の承認（選択 1）。PR #223〜#225（#223・#224 は文書、#225 は PC情報の破棄のサーバ反映）。新規 migration なし（47）。readiness exit 0（`commit=bdefcec`）、未認証 401（削除を含む）、公開 URL 302、level 50 以上・5xx 0、`NRestarts=0`、`ops_estop` は停止していない。事前ダンプ `ai_helpdesk_preview-20261205-201446.dump`。戻し先 `20261205T191613-d5ff27a75f96` |
| 2026-12-05 20:44 | Staging | `20261205T204433-1acba438101f` | 成功 | PR #226〜#228（#226・#227 は文書、#228 は 1 回目のブラウザ端末情報が保存されない問題の修正）。新規 migration なし（47）。readiness exit 0（`commit=1acba43`）、未認証 401、公開 URL 302、level 50 以上・5xx 0、`NRestarts=0`、修正を含む画面ブリッジを確認。事前ダンプ `ai_helpdesk_stg-20261205-204432.dump`。戻し先 `20261205T200120-bdefcecd5a34`。Access ログイン後の操作は未確認。本番は `bdefcec` のまま |
| 2026-12-05 20:56 | 本番 | `20261205T205654-1acba438101f` | 成功 | 所有者の承認（選択 1）。PR #226〜#228（#226・#227 は文書、#228 は 1 回目のブラウザ端末情報が保存されない問題の修正）。新規 migration なし（47）。readiness exit 0（`commit=1acba43`）、未認証 401（削除を含む）、公開 URL 302、level 50 以上・5xx 0、`NRestarts=0`、修正を含む画面ブリッジを確認、`ops_estop` は停止していない、承認済みナレッジ 9 件。事前ダンプ `ai_helpdesk_preview-20261205-205649.dump`（TABLE DATA 43）。戻し先 `20261205T201454-bdefcecd5a34`。Access ログイン後の操作は未確認 |

事後確認（2026-11-11 20:14 JST）:

- 本番 / Staging とも `/api/health` は 200・`commit=1e2607c`・`db=ok`。
- 本番 / Staging とも migrations 45、ops 6 テーブル、`ops_skills` 7 行、`ops_estop` 1 行。
- 本番は `OPS_UI_PRIMARY=true`、`/` 新UI（12メニュー・移行バナー）をオーナーが確認。
- 配備前の直近ダンプ: `ai_helpdesk_preview-20261111-023320.dump`（266,820 bytes、37 migrations 時点）。
- 本番の配備後ダンプ: `ai_helpdesk_preview-20261111-202323.dump`（283,777 bytes、sha256 は `backup.log` に記録）。
- 初回失敗の `.tmp`（350MB）と旧 `.tmp`（34MB）は削除済み。

## 9. 参照

- 移行計画・各段の実装: [docs/100](100-ops-console-migration.md)
- 配備スクリプト: `scripts/deploy-release.sh`、unit テンプレート `ops/systemd/ai-helpdesk-prod-api.service`
- 正本の手順: [docs/82](82-promotion-runbook-20261106.md)、[docs/85](85-production-cutover-20261106.md)
- 前回の配備記録: [docs/98](98-deploy-webui-20261111.md)
