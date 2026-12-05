-- 046: ⑦ ナレッジDB のアーカイブ（AI の回答対象から除外）をサーバに保存する
--
-- knowledge の行は更新しない。更新すると updated_at が approved_at を超え、
-- 復元しても AI の根拠（docs/64 §2）に戻らなくなるため、別の表に持つ。

CREATE TABLE IF NOT EXISTS knowledge_archives (
  knowledge_id uuid PRIMARY KEY REFERENCES knowledge(id) ON DELETE CASCADE,
  archived_by text NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT now()
);
