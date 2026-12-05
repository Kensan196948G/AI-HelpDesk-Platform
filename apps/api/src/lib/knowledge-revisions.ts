/**
 * 「改訂」の下書き（docs/64 §16）。承認すると対象の KB が同じ番号の新しい版になる。
 * 承認されるまで対象の行は変えないので、直前の版が AI の根拠のまま残る。
 */
import type { sql } from '../db.js';
import { ApiError, conflict } from '../errors.js';
import { jsonbValue } from './jsonb-value.js';
import { lockKnowledge, saveKnowledgeSymptomTags } from './knowledge-publish.js';

type Tx = Parameters<Parameters<typeof sql.begin>[1]>[0];

export interface RevisionLink {
  draft_id: string;
  target_id: string;
  base_version: number;
  applied_at: Date | null;
}

export async function findRevision(tx: Tx | typeof sql, draftId: string) {
  const rows = await tx<RevisionLink[]>`
    SELECT draft_id, target_id, base_version, applied_at
    FROM knowledge_revisions WHERE draft_id = ${draftId}
  `;
  return rows[0] ?? null;
}

/** 反映済みの改訂下書きは、記録として残すだけで編集しない。 */
export function assertNotApplied(link: RevisionLink | null): void {
  if (link?.applied_at) throw conflict('この改訂は反映済みです。画面を再読み込みしてください。');
}

/** 旧画面の経路は改訂を扱えない（別の番号で公開されてしまう）ので止める。 */
export async function assertNotRevisionDraft(tx: Tx | typeof sql, id: string): Promise<void> {
  if (await findRevision(tx, id)) {
    throw conflict('改訂の下書きは、運用統合の画面で操作してください。');
  }
}

async function lockTarget(tx: Tx, targetId: string) {
  const target = await lockKnowledge(tx, targetId);
  const archived = await tx`SELECT 1 FROM knowledge_archives WHERE knowledge_id = ${targetId}`;
  if (!target || target.status !== 'approved' || archived.length > 0) {
    throw conflict('改訂対象は、アーカイブされていない承認済みのナレッジにしてください。');
  }
  return target;
}

/**
 * 下書きの保存で改訂対象を指定（null は新規ナレッジに戻す）。呼び出し側が下書きをロックする。
 * 基準の版は、対象を指定したときのまま保つ。保存のたびに進めると、その間に公開された改訂を
 * 気づかずに上書きする。差戻し後の保存（refreshBase）だけは、確認し直したものとして進める。
 */
export async function setRevisionTarget(
  tx: Tx,
  draftId: string,
  targetId: string | null,
  refreshBase: boolean,
): Promise<void> {
  if (!targetId) {
    await tx`DELETE FROM knowledge_revisions WHERE draft_id = ${draftId} AND applied_at IS NULL`;
    return;
  }
  if (targetId === draftId) throw conflict('下書き自身は改訂対象にできません。');
  const target = await lockTarget(tx, targetId);
  await tx`
    INSERT INTO knowledge_revisions (draft_id, target_id, base_version)
    VALUES (${draftId}, ${targetId}, ${target.version})
    ON CONFLICT (draft_id) DO UPDATE
      SET target_id = EXCLUDED.target_id,
          base_version = CASE
            WHEN ${refreshBase} OR knowledge_revisions.target_id <> EXCLUDED.target_id
            THEN EXCLUDED.base_version
            ELSE knowledge_revisions.base_version
          END
  `;
}

interface RevisionDraft {
  id: string;
  title: string;
  symptom: string;
  cause: string;
  steps: string;
  keywords: string[] | null;
  category: string | null;
  symptom_tags?: string[] | null;
  author_email: string | null;
  source_case_ref: string | null;
}

/** 承認した下書きの内容を対象の新しい版にする。検査は呼び出し側が下書きに対して済ませる。 */
export async function applyRevision(
  tx: Tx,
  draft: RevisionDraft,
  link: RevisionLink,
  approval: { authorId: string; approverId: string; approverEmail: string },
): Promise<{ id: string; kbNo: string; publishedVersion: number }> {
  const target = await lockTarget(tx, link.target_id);
  if (Number(target.version) !== Number(link.base_version)) {
    throw new ApiError(
      409,
      'KB_REVISION_TARGET_CHANGED',
      '改訂対象が更新されています。差し戻して、作成者に確認し直してもらってください。',
    );
  }
  const publishedVersion = Number(target.version) + 1;
  const previous = {
    version: target.version,
    title: target.title,
    symptom: target.symptom,
    cause: target.cause,
    steps: target.steps,
    keywords: target.keywords ?? [],
    category: target.category,
    authorEmail: target.author_email,
    approverEmail: target.approver_email,
    approvedAt: target.approved_at,
    authorId: target.author_id,
    approverId: target.approver_id,
    symptomTags: target.symptom_tags ?? null,
    sourceHandoverId: target.source_handover_id ?? null,
    sourceCaseRef: target.source_case_ref ?? null,
  };
  await tx`
    UPDATE knowledge
    SET title = ${draft.title},
        symptom = ${draft.symptom},
        cause = ${draft.cause},
        steps = ${draft.steps},
        keywords = ${draft.keywords ?? []},
        category = ${draft.category},
        symptom_tags = NULL,
        author_id = ${approval.authorId},
        author_email = ${draft.author_email},
        approver_id = ${approval.approverId},
        approver_email = ${approval.approverEmail},
        approved_at = now(),
        version = ${publishedVersion},
        source_case_ref = COALESCE(${draft.source_case_ref}, source_case_ref)
    WHERE id = ${target.id}
  `;
  await saveKnowledgeSymptomTags(tx, { ...draft, id: target.id });
  // 下書きの行は記録として残す。承認待ちにも AI の根拠にもしない。
  await tx`UPDATE knowledge SET status = 'draft' WHERE id = ${draft.id}`;
  await tx`
    UPDATE knowledge_revisions
    SET previous = ${jsonbValue(previous)}, applied_version = ${publishedVersion}, applied_at = now()
    WHERE draft_id = ${draft.id}
  `;
  return { id: target.id, kbNo: target.kb_no, publishedVersion };
}
