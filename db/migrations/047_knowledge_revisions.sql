-- 047: 「改訂」の下書きを、同じ番号の新しい版にする（docs/64 §16）
--
-- knowledge の定義は変えない。改訂の下書きと対象の対応をこの表に持つ。
-- 承認すると対象の行を新しい版に書き換え、直前の版を previous に残す。

CREATE TABLE IF NOT EXISTS knowledge_revisions (
  draft_id uuid PRIMARY KEY REFERENCES knowledge(id) ON DELETE CASCADE,
  target_id uuid NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
  base_version integer NOT NULL,
  previous jsonb,
  applied_version integer,
  applied_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (draft_id <> target_id)
);
