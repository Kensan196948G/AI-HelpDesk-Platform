/**
 * ナレッジを公開する前の検査と記録。旧画面の経路（routes/knowledge.ts）と運用統合 UI の経路
 * （routes/ops-knowledge.ts）で同じ条件を使う（docs/64 §10、§11）。
 */
import type { sql } from '../db.js';
import { effectiveSymptomTags, symptomTagsMatchContent } from '../domain/knowledge-content.js';
import { containsDeviceInfo } from '../domain/pii.js';
import { ApiError, conflict } from '../errors.js';
import { assistEnabled } from '../support-session/propagate.js';

/** 承認の前に、保存済みの本文と keywords に端末情報が無いことを確かめる。 */
export function assertNoDeviceInfo(row: {
  title: string;
  symptom: string;
  cause: string;
  steps: string;
  keywords?: string[] | null;
  symptom_tags?: string[] | null;
}): void {
  const fields = [
    row.title,
    row.symptom,
    row.cause,
    row.steps,
    ...(row.keywords ?? []),
    ...(row.symptom_tags ?? []),
  ];
  if (fields.some(containsDeviceInfo)) {
    throw new ApiError(
      409,
      'KB_CONTAINS_DEVICE_INFO',
      '本文に端末情報が含まれているため承認できません。差し戻して起票し直してください。',
    );
  }
}

const CONTENT_CHANGED_MESSAGE =
  '確認後に本文が更新されています。一覧を更新して確認し直してください。';

export function contentChanged(): ApiError {
  return new ApiError(409, 'KB_CONTENT_CHANGED', CONTENT_CHANGED_MESSAGE);
}

/** 行ロックを取って読む。判定は取得後の行で行い、トランザクションの前に読んだ値を信用しない。 */
export async function lockKnowledge(tx: any, id: string): Promise<any> {
  const rows = await tx`SELECT * FROM knowledge WHERE id = ${id} FOR UPDATE`;
  return rows[0] ?? null;
}

/**
 * 列のタグが本文から求めた値と違えば公開しない（docs/64 §11）。承認の前の行にタグを書く経路は無いので、
 * 違うのは手で書き換えられたときだけである。語彙の外の値もここで止まる。黙って直さない。
 */
export function assertSymptomTagsMatch(row: {
  title: string;
  symptom: string;
  symptom_tags?: string[] | null;
}): void {
  if (!symptomTagsMatchContent(row)) {
    throw new ApiError(
      409,
      'KB_SYMPTOM_TAGS_INVALID',
      '症状タグが本文と一致しないため承認できません。差し戻して起票し直してください。',
    );
  }
}

/**
 * 承認者が確認した指紋に入っている固定の症状タグを保存する（docs/63 §12、docs/64 §11）。
 * ロックの後に検査した行から求め、入力を使わない。
 * 機能が無効の間は 035 が未適用でも承認を止めないよう書かない（読むときに本文から求める）。
 */
export async function saveKnowledgeSymptomTags(
  tx: Parameters<Parameters<typeof sql.begin>[1]>[0],
  row: { id: string; title: string; symptom: string; symptom_tags?: string[] | null },
): Promise<void> {
  if (!assistEnabled()) return;
  await tx`
    UPDATE knowledge SET symptom_tags = ${effectiveSymptomTags(row)}
    WHERE id = ${row.id}
  `;
}
