import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireApproverActor, requireHelpdeskActor } from '../auth/helpdesk-scope.js';
import { sameHuman } from '../auth/shared-identity.js';
import { authenticateUi } from '../auth/ui.js';
import { sql } from '../db.js';
import { knowledgeContentHash } from '../domain/knowledge-content.js';
import { redactKnowledgeKeywords, redactKnowledgeText } from '../domain/pii.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { appendAudit } from '../lib/audit-log.js';
import { jsonbValue } from '../lib/jsonb-value.js';
import {
  assertNoDeviceInfo,
  assertSymptomTagsMatch,
  contentChanged,
  lockKnowledge,
  saveKnowledgeSymptomTags,
} from '../lib/knowledge-publish.js';
import {
  applyRevision,
  assertNotApplied,
  findRevision,
  setRevisionTarget,
} from '../lib/knowledge-revisions.js';
import { nextKbNo } from '../lib/numbers.js';
import { ensureAuthorUser, userIdForEmail } from '../lib/users.js';

/**
 * 運用統合 UI の ⑤ ナレッジ下書き・⑥ 承認・⑦ ナレッジDB・監査ログ（docs/100 P3b）。
 *
 * - 既存の `knowledge` テーブルをそのまま使う（AI の根拠検索も同じ表を読む）。
 * - Access の本人はメールで識別し、`users` の id も author_id / approver_id に記録する。
 *   AI の根拠（findApprovedKnowledge）は id で職務分離を判定するため、id が無い行は根拠にならない。
 * - 承認は **approver ロール** かつ **申請者本人以外**（職務分掌）。サーバが正本。
 * - 公開の条件は旧画面の経路と同じ（4 項目の確認、確認した本文の指紋、端末情報の検査）。
 */

type KbStatus = 'draft' | 'pending' | 'approved' | 'rejected';

interface KnowledgeRow {
  id: string;
  kb_no: string;
  title: string;
  symptom: string;
  cause: string;
  steps: string;
  keywords: string[] | null;
  status: KbStatus;
  version: number;
  author_id: string | null;
  author_email: string | null;
  approver_email: string | null;
  category: string | null;
  symptom_tags?: string[] | null;
  archived?: boolean;
  revision_target_id?: string | null;
  revision_target_no?: string | null;
  source_case_ref: string | null;
  approved_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const DraftSchema = z.object({
  title: z.string().trim().min(1).max(200),
  symptom: z.string().trim().max(4000).default(''),
  cause: z.string().trim().max(4000).default(''),
  steps: z.array(z.string().trim().min(1).max(1000)).max(50).default([]),
  keywords: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
  category: z.string().trim().max(40).default('other'),
  ticketRef: z.string().trim().max(60).optional(),
  // 画面は 'draft' で保存してから承認申請する。省略は従来どおり承認待ち。
  status: z.enum(['draft', 'pending']).default('pending'),
});

/**
 * 保存と申請は、どちらかを必ず指定する。
 * targetId は改訂対象（省略は変更しない、null は新規ナレッジ）。
 */
const UpdateSchema = DraftSchema.extend({
  status: z.enum(['draft', 'pending']),
  targetId: z.string().uuid().nullable().optional(),
});

const ReturnSchema = z.object({
  comment: z.string().trim().min(1).max(2000),
  checklist: z
    .object({
      reproducible: z.boolean(),
      noSecrets: z.boolean(),
      noBlame: z.boolean(),
      scopeClear: z.boolean(),
    })
    .optional(),
});

const ApproveSchema = z.object({
  // 承認者が確認した内容の指紋（一覧が返す contentHash）。
  contentHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  // 承認者が確認した改訂対象。新規ナレッジは省略か null。
  targetId: z.string().uuid().nullable().optional(),
  checklist: z.object({
    reproducible: z.literal(true),
    noSecrets: z.literal(true),
    noBlame: z.literal(true),
    scopeClear: z.literal(true),
  }),
  comment: z.string().trim().max(2000).default(''),
});

function ms(value: Date | string | null): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

/** 保存前の伏せ字（AGENTS.md §6）。旧画面の経路（ui-sync）と同じ関数を使う。 */
function redactDraft(input: z.infer<typeof DraftSchema>) {
  return {
    title: redactKnowledgeText(input.title).text,
    symptom: redactKnowledgeText(input.symptom).text,
    cause: redactKnowledgeText(input.cause).text,
    steps: redactKnowledgeText(input.steps.join('\n')).text,
    keywords: redactKnowledgeKeywords(input.keywords),
  };
}

function stepLines(steps: string): string[] {
  return String(steps || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 画面（⑦ ナレッジDB）が使う形。 */
export function toUiKb(row: KnowledgeRow): Record<string, unknown> {
  const approvedAt = ms(row.approved_at) ?? ms(row.updated_at) ?? Date.now();
  return {
    id: row.kb_no,
    serverId: row.id,
    cat: row.category ?? 'other',
    title: row.title,
    symptom: row.symptom,
    cause: row.cause,
    steps: stepLines(row.steps),
    keywords: Array.isArray(row.keywords) ? row.keywords : [],
    version: `${row.version}.0`,
    status: row.archived ? 'archived' : 'active',
    author: row.author_email ?? '-',
    approvedBy: row.approver_email ?? '-',
    approvedAt,
    updatedAt: ms(row.updated_at) ?? approvedAt,
    use: 0,
    helpful: 0,
    notHelpful: 0,
    sources: [],
    history: [],
  };
}

const DRAFT_STATUS: Record<string, string> = {
  draft: 'draft',
  pending: 'review',
  rejected: 'returned',
  approved: 'approved',
};

const CHECK_KEYS = ['reproducible', 'noSecrets', 'noBlame', 'scopeClear'] as const;

interface ReviewRow {
  knowledge_id: string;
  decision: 'approved' | 'rejected';
  comment: string | null;
  checklist: Record<string, boolean> | null;
  reviewer_email: string | null;
  created_at: Date | string;
}

function toUiReview(row: ReviewRow): Record<string, unknown> {
  return {
    by: row.reviewer_email ?? '-',
    at: ms(row.created_at) ?? Date.now(),
    result: row.decision === 'approved' ? '承認' : '差戻し',
    comment: row.comment ?? '',
    checks: CHECK_KEYS.map((key) => row.checklist?.[key] === true),
  };
}

async function loadReviews(ids: string[]): Promise<Map<string, ReviewRow[]>> {
  const map = new Map<string, ReviewRow[]>();
  if (ids.length === 0) return map;
  const rows = await sql<ReviewRow[]>`
    SELECT r.knowledge_id, r.decision, r.comment, r.checklist, u.email AS reviewer_email,
           r.created_at
    FROM knowledge_reviews r
    LEFT JOIN users u ON u.id = r.reviewer_id
    WHERE r.knowledge_id = ANY(${ids}::uuid[])
    ORDER BY r.created_at
  `;
  for (const row of rows) {
    const list = map.get(row.knowledge_id) ?? [];
    list.push(row);
    map.set(row.knowledge_id, list);
  }
  return map;
}

/** 画面（⑤ 下書き・⑥ 承認）が使う形。 */
export function toUiDraft(row: KnowledgeRow, reviews: ReviewRow[] = []): Record<string, unknown> {
  return {
    id: row.kb_no,
    serverId: row.id,
    title: row.title,
    cat: row.category ?? 'other',
    symptom: row.symptom,
    cause: row.cause,
    steps: stepLines(row.steps),
    keywords: Array.isArray(row.keywords) ? row.keywords : [],
    status: DRAFT_STATUS[row.status] ?? 'draft',
    applicant: row.author_email ?? '-',
    submittedAt: ms(row.updated_at) ?? Date.now(),
    createdAt: ms(row.created_at) ?? Date.now(),
    ticketId: row.source_case_ref ?? '',
    target: row.revision_target_no ?? null,
    targetServerId: row.revision_target_id ?? null,
    // 承認のときに送り返す。画面で確認した本文と、公開する本文を束ねる。
    contentHash: knowledgeContentHash(row),
    masked: [],
    reviews: reviews.map(toUiReview),
    aiReview: null,
    history: [],
  };
}

/** 下書き 1 件を改訂対象つきで読む。 */
async function loadDraftRow(id: string): Promise<KnowledgeRow | undefined> {
  const rows = await sql<KnowledgeRow[]>`
    SELECT k.*, r.target_id AS revision_target_id, t.kb_no AS revision_target_no
    FROM knowledge k
    LEFT JOIN knowledge_revisions r ON r.draft_id = k.id
    LEFT JOIN knowledge t ON t.id = r.target_id
    WHERE k.id = ${id}
    LIMIT 1
  `;
  return rows[0];
}

async function isApprover(roles: readonly string[] | undefined): Promise<boolean> {
  return Array.isArray(roles) && roles.includes('approver');
}

/** `/ops` の初期表示用（⑤⑥⑦）。承認者かどうかで下書きの範囲が変わる。 */
export async function loadKnowledgeForUi(
  email: string,
  approver: boolean,
): Promise<{ drafts: Record<string, unknown>[]; approved: Record<string, unknown>[] }> {
  // 反映済みの改訂下書きは記録として残るだけなので、一覧に出さない。
  const own = approver ? sql`` : sql`AND k.author_email = ${email}`;
  const drafts = await sql<KnowledgeRow[]>`
    SELECT k.*, r.target_id AS revision_target_id, t.kb_no AS revision_target_no
    FROM knowledge k
    LEFT JOIN knowledge_revisions r ON r.draft_id = k.id
    LEFT JOIN knowledge t ON t.id = r.target_id
    WHERE k.status IN ('draft', 'pending', 'rejected') AND r.applied_at IS NULL ${own}
    ORDER BY k.updated_at DESC LIMIT 100
  `;
  const approved = await sql<KnowledgeRow[]>`
    SELECT k.*,
           EXISTS (SELECT 1 FROM knowledge_archives a WHERE a.knowledge_id = k.id) AS archived
    FROM knowledge k WHERE k.status = 'approved'
    ORDER BY k.approved_at DESC NULLS LAST, k.updated_at DESC LIMIT 100
  `;
  const reviews = await loadReviews(drafts.map((row) => row.id));
  return {
    drafts: drafts.map((row) => toUiDraft(row, reviews.get(row.id))),
    approved: approved.map(toUiKb),
  };
}

/** `/ops` の監査タブ用（直近 50 件）。権限が無ければ空で返す。 */
export async function loadAuditForUi(roles: readonly string[]): Promise<Record<string, unknown>[]> {
  if (!roles.some((role) => ['approver', 'auditor', 'helpdesk'].includes(role))) return [];
  const rows = await sql<
    {
      action: string;
      target_type: string;
      target_id: string;
      detail: Record<string, unknown> | null;
      actor_name: string | null;
      created_at: Date | string;
    }[]
  >`
    SELECT a.action, a.target_type, a.target_id, a.detail, u.name AS actor_name, a.created_at
    FROM audit_log a
    LEFT JOIN users u ON u.id = a.actor_id
    ORDER BY a.created_at DESC, a.id DESC
    LIMIT 50
  `;
  return rows.map((row) => {
    const detail = row.detail ?? {};
    const email = typeof detail.email === 'string' ? detail.email : null;
    return {
      t: ms(row.created_at) ?? Date.now(),
      actor: row.actor_name ?? email ?? 'システム',
      action: row.action,
      target: row.target_id,
      detail: typeof detail.note === 'string' ? detail.note : '',
      targetType: row.target_type,
    };
  });
}

/** `/ops` の ⑦AI・Skills 画面用。カテゴリ単位の Skill 版と反映ログ。 */
export async function loadSkillsForUi(): Promise<{
  skills: Record<string, { name: string; minor: number; updatedAt: number }>;
  reflect: Record<string, unknown>[];
}> {
  const skills = await sql<
    { category: string; name: string; minor: number; updated_at: Date | string }[]
  >`
    SELECT category, name, minor, updated_at FROM ops_skills ORDER BY category
  `;
  const map: Record<string, { name: string; minor: number; updatedAt: number }> = {};
  for (const row of skills) {
    map[row.category] = {
      name: row.name,
      minor: row.minor,
      updatedAt: ms(row.updated_at) ?? Date.now(),
    };
  }
  const reflect = await sql<
    {
      kb_no: string;
      kb_version: number;
      skill_name: string;
      skill_version: string;
      index_size: number;
      action: string;
      actor_email: string | null;
      created_at: Date | string;
    }[]
  >`
    SELECT kb_no, kb_version, skill_name, skill_version, index_size, action, actor_email, created_at
    FROM ops_reflect ORDER BY created_at DESC LIMIT 50
  `;
  return {
    skills: map,
    reflect: reflect.map((row) => ({
      t: ms(row.created_at) ?? Date.now(),
      kbId: row.kb_no,
      ver: `${row.kb_version}.0`,
      skill: row.skill_name,
      skillVer: row.skill_version,
      indexSize: row.index_size,
      by: row.actor_email ?? '-',
      action: row.action,
    })),
  };
}

export async function opsKnowledgeRoutes(app: FastifyInstance): Promise<void> {
  /** ⑤下書き・⑥承認待ち・⑦承認済みをまとめて返す。 */
  app.get('/ops/knowledge', { preHandler: authenticateUi }, async (request) => {
    if (!request.uiEmail) throw badRequest('UI の認証情報がありません。');
    const approver = await isApprover(request.uiRoles);
    const data = await loadKnowledgeForUi(request.uiEmail, approver);
    return { ok: true, approver, drafts: data.drafts, approved: data.approved };
  });

  /** ⑤ 下書きの作成（解決記録から作る）。 */
  app.post(
    '/ops/knowledge',
    { preHandler: authenticateUi, bodyLimit: 64 * 1024 },
    async (request) => {
      if (!request.uiEmail) throw badRequest('UI の認証情報がありません。');
      const email = request.uiEmail;
      // 下書きを作れるのはヘルプデスク相当だけ（docs/01 §4）。
      const actor = await requireHelpdeskActor(email);
      const input = DraftSchema.parse(request.body ?? {});
      const content = redactDraft(input);
      const authorId = await ensureAuthorUser(email, actor.name ?? email);
      const id = await sql.begin(async (tx) => {
        const kbNo = await nextKbNo(tx);
        const rows = (await tx`
          INSERT INTO knowledge (
            kb_no, title, symptom, cause, steps, keywords, status, version,
            author_id, author_email, category, source_case_ref
          ) VALUES (
            ${kbNo}, ${content.title}, ${content.symptom}, ${content.cause},
            ${content.steps}, ${content.keywords}, ${input.status}, 1,
            ${authorId}, ${email}, ${input.category}, ${input.ticketRef ?? null}
          )
          RETURNING id
        `) as unknown as { id: string }[];
        const created = rows[0];
        if (!created) throw new Error('knowledge insert failed');
        await appendAudit(tx, {
          actorId: authorId,
          action: 'ops.knowledge.draft',
          targetType: 'knowledge',
          targetId: kbNo,
          detail: { email, category: input.category, ticket: input.ticketRef ?? null },
        });
        return created.id;
      });
      const row = await loadDraftRow(id);
      if (!row) throw notFound('下書きが見つかりません。');
      return { ok: true, draft: toUiDraft(row) };
    },
  );

  /**
   * ⑤ 下書きの保存と承認申請。作成者本人だけが書き換えられる
   * （他人が差し替えて自分で承認すると、職務分掌を抜けられる）。
   */
  app.put(
    '/ops/knowledge/:id',
    { preHandler: authenticateUi, bodyLimit: 64 * 1024 },
    async (request) => {
      if (!request.uiEmail) throw badRequest('UI の認証情報がありません。');
      const email = request.uiEmail;
      await requireHelpdeskActor(email);
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const input = UpdateSchema.parse(request.body ?? {});
      const content = redactDraft(input);
      const userId = await userIdForEmail(email);
      await sql.begin(async (tx) => {
        const row = (await lockKnowledge(tx, id)) as KnowledgeRow | null;
        if (!row) throw notFound('下書きが見つかりません。');
        const own = row.author_id
          ? row.author_id === userId
          : row.author_email?.toLowerCase() === email.toLowerCase();
        if (!own) throw forbidden('下書きを書き換えられるのは作成者本人だけです。');
        // 承認待ちは書き換えない（旧画面の経路と同じ）。承認者が見た本文と判定の記録を保つ。
        if (row.status !== 'draft' && row.status !== 'rejected') {
          throw conflict('承認待ち・公開済みのナレッジは更新できません。');
        }
        assertNotApplied(await findRevision(tx, id));
        if (input.targetId !== undefined) {
          await setRevisionTarget(tx, id, input.targetId, row.status === 'rejected');
        }
        await tx`
          UPDATE knowledge
          SET title = ${content.title},
              symptom = ${content.symptom},
              cause = ${content.cause},
              steps = ${content.steps},
              keywords = ${content.keywords},
              category = ${input.category},
              status = ${input.status}
          WHERE id = ${id}
        `;
        await appendAudit(tx, {
          actorId: userId,
          action: input.status === 'pending' ? 'ops.knowledge.submit' : 'ops.knowledge.save',
          targetType: 'knowledge',
          targetId: row.kb_no,
          detail: { email },
        });
      });
      const row = await loadDraftRow(id);
      if (!row) throw notFound('下書きが見つかりません。');
      const reviews = await loadReviews([id]);
      return { ok: true, draft: toUiDraft(row, reviews.get(id)) };
    },
  );

  /** ⑥ 差戻し（approver のみ・申請者本人は不可・理由必須）。 */
  app.post(
    '/ops/knowledge/:id/return',
    { preHandler: authenticateUi, bodyLimit: 8 * 1024 },
    async (request) => {
      if (!request.uiEmail) throw badRequest('UI の認証情報がありません。');
      const email = request.uiEmail;
      const actor = await requireApproverActor(email, request.uiRoles);
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const input = ReturnSchema.parse(request.body ?? {});
      const reviewerId = await ensureAuthorUser(email, actor.name ?? email);
      await sql.begin(async (tx) => {
        const row = (await lockKnowledge(tx, id)) as KnowledgeRow | null;
        if (!row) throw notFound('ナレッジが見つかりません。');
        if (row.status !== 'pending') throw conflict('承認待ちのナレッジではありません。');
        if (
          row.author_id === reviewerId ||
          row.author_email?.toLowerCase() === email.toLowerCase()
        ) {
          throw forbidden('自分が作成した下書きは差し戻せません（職務分掌）。');
        }
        await tx`UPDATE knowledge SET status = 'rejected' WHERE id = ${id}`;
        await tx`
          INSERT INTO knowledge_reviews (
            knowledge_id, reviewer_id, decision, comment, checklist,
            content_hash, reviewed_version
          )
          VALUES (${id}, ${reviewerId}, 'rejected', ${input.comment},
            ${jsonbValue(input.checklist ?? {})}, ${knowledgeContentHash(row)}, ${row.version})
        `;
        await appendAudit(tx, {
          actorId: reviewerId,
          action: 'ops.knowledge.return',
          targetType: 'knowledge',
          targetId: row.kb_no,
          detail: { email, note: input.comment },
        });
      });
      return { ok: true };
    },
  );

  /** ⑥ 承認（approver のみ・申請者本人は不可）。 */
  app.post(
    '/ops/knowledge/:id/approve',
    { preHandler: authenticateUi, bodyLimit: 8 * 1024 },
    async (request) => {
      if (!request.uiEmail) throw badRequest('UI の認証情報がありません。');
      const email = request.uiEmail;
      const actor = await requireApproverActor(email, request.uiRoles);
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const input = ApproveSchema.parse(request.body ?? {});
      const approverId = await ensureAuthorUser(email, actor.name ?? email);
      const reflected = await sql.begin(async (tx) => {
        // 判定はロックを取った後の行で行う。
        const row = (await lockKnowledge(tx, id)) as KnowledgeRow | null;
        if (!row) throw notFound('ナレッジが見つかりません。');
        if (row.status !== 'pending') throw conflict('承認待ちのナレッジではありません。');
        // 修正前の ops の下書きは author_id が無いので、記録済みのメールから解決する。
        const authorId =
          row.author_id ??
          (row.author_email
            ? ((await userIdForEmail(row.author_email)) ??
              (await ensureAuthorUser(row.author_email, row.author_email)))
            : null);
        if (!authorId) {
          throw conflict('作成者を確認できないため承認できません。起票し直してください。');
        }
        if (authorId === approverId || row.author_email?.toLowerCase() === email.toLowerCase()) {
          throw forbidden('自分が作成した下書きは承認できません（職務分掌）。');
        }
        const hash = knowledgeContentHash(row);
        if (hash !== input.contentHash) throw contentChanged();
        const revision = await findRevision(tx, row.id);
        assertNotApplied(revision);
        // 画面で確認した後に改訂対象が変わった場合も、確認し直してもらう。
        if ((input.targetId ?? null) !== (revision?.target_id ?? null)) throw contentChanged();
        assertNoDeviceInfo(row);
        assertSymptomTagsMatch(row);
        // 公開される行。新規は下書きの行、改訂は対象の行（番号は変わらない）。
        let published = { id: row.id, kbNo: row.kb_no, publishedVersion: Number(row.version) + 1 };
        if (revision) {
          published = await applyRevision(tx, row, revision, {
            authorId,
            approverId,
            approverEmail: email,
          });
        } else {
          await tx`
            UPDATE knowledge
            SET status = 'approved',
                author_id = ${authorId},
                approver_id = ${approverId},
                approver_email = ${email},
                approved_at = now(),
                version = ${published.publishedVersion}
            WHERE id = ${row.id}
          `;
          await saveKnowledgeSymptomTags(tx, row);
        }
        const { publishedVersion } = published;
        await tx`
          INSERT INTO knowledge_reviews (
            knowledge_id, reviewer_id, decision, comment, checklist,
            content_hash, reviewed_version, published_version
          )
          VALUES (${row.id}, ${approverId}, 'approved', ${input.comment},
            ${jsonbValue(input.checklist)}, ${hash}, ${row.version}, ${publishedVersion})
        `;
        // ⑦ AI・Skills 反映: カテゴリの Skill を 1 つ進め、反映ログを残す（外部呼び出しなし）。
        const category = row.category ?? 'other';
        const skillName = `helpdesk-${category}`;
        const bumped = (await tx`
          UPDATE ops_skills SET minor = minor + 1, updated_at = now()
          WHERE category = ${category}
          RETURNING minor
        `) as unknown as { minor: number }[];
        let minor = bumped[0]?.minor;
        if (minor === undefined) {
          const inserted = (await tx`
            INSERT INTO ops_skills (category, name, minor)
            VALUES (${category}, ${skillName}, 1)
            RETURNING minor
          `) as unknown as { minor: number }[];
          minor = inserted[0]?.minor ?? 1;
        }
        const counted = (await tx`
          SELECT count(*)::int AS n FROM knowledge
          WHERE status = 'approved' AND category = ${category}
        `) as unknown as { n: number }[];
        const indexSize = counted[0]?.n ?? 0;
        await tx`
          INSERT INTO ops_reflect (
            kb_no, kb_version, skill_name, skill_version, index_size, action, actor_email
          ) VALUES (
            ${published.kbNo}, ${publishedVersion}, ${skillName}, ${`1.${minor}`}, ${indexSize},
            ${revision || row.version > 1 ? '改訂' : '新規'}, ${email}
          )
        `;
        await appendAudit(tx, {
          actorId: approverId,
          action: 'ops.knowledge.approve',
          targetType: 'knowledge',
          targetId: published.kbNo,
          detail: {
            email,
            ...(revision ? { revisionDraft: row.kb_no } : {}),
            author: row.author_email ?? null,
            sharedIdentity: sameHuman(email, row.author_email),
            contentHash: hash,
            publishedVersion,
          },
        });
        return { id: published.id, skillName, skillVersion: `1.${minor}`, indexSize, category };
      });
      const { id: publishedId, ...reflect } = reflected;
      const after = await sql<KnowledgeRow[]>`
        SELECT * FROM knowledge WHERE id = ${publishedId} LIMIT 1
      `;
      const updated = after[0];
      if (!updated) throw notFound('ナレッジが見つかりません。');
      return { ok: true, kb: toUiKb(updated), reflect };
    },
  );

  /** ⑦ アーカイブ（AI の回答対象から除外）と復元。knowledge の行は書き換えない。 */
  app.post(
    '/ops/knowledge/:id/archive',
    { preHandler: authenticateUi, bodyLimit: 1024 },
    async (request) => {
      if (!request.uiEmail) throw badRequest('UI の認証情報がありません。');
      const email = request.uiEmail;
      const actor = await requireApproverActor(email, request.uiRoles);
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const { archived } = z.object({ archived: z.boolean() }).parse(request.body ?? {});
      const actorId = await ensureAuthorUser(email, actor.name ?? email);
      await sql.begin(async (tx) => {
        const row = (await lockKnowledge(tx, id)) as KnowledgeRow | null;
        if (!row) throw notFound('ナレッジが見つかりません。');
        if (row.status !== 'approved') throw conflict('承認済みのナレッジではありません。');
        const changed = archived
          ? await tx`
              INSERT INTO knowledge_archives (knowledge_id, archived_by) VALUES (${id}, ${email})
              ON CONFLICT (knowledge_id) DO NOTHING RETURNING knowledge_id
            `
          : await tx`
              DELETE FROM knowledge_archives WHERE knowledge_id = ${id} RETURNING knowledge_id
            `;
        if (changed.length === 0) return;
        await appendAudit(tx, {
          actorId,
          action: archived ? 'ops.knowledge.archive' : 'ops.knowledge.restore',
          targetType: 'knowledge',
          targetId: row.kb_no,
          detail: { email },
        });
      });
      return { ok: true, archived };
    },
  );

  /** ⑦ AI・Skills 反映（カテゴリの Skill 版と反映ログ）。 */
  app.get('/ops/skills', { preHandler: authenticateUi }, async () => {
    const data = await loadSkillsForUi();
    return { ok: true, skills: data.skills, reflect: data.reflect };
  });

  /** 監査ログ（直近 50 件）。担当者・承認者・監査担当のみ。 */
  app.get('/ops/audit', { preHandler: authenticateUi }, async (request) => {
    if (!request.uiEmail) throw badRequest('UI の認証情報がありません。');
    const roles = request.uiRoles ?? [];
    if (!roles.some((role) => ['approver', 'auditor', 'helpdesk'].includes(role))) {
      throw forbidden('この操作は担当者・承認者・監査担当のみ実行できます。');
    }
    const rows = await sql<
      {
        action: string;
        target_type: string;
        target_id: string;
        detail: Record<string, unknown> | null;
        actor_name: string | null;
        created_at: Date | string;
      }[]
    >`
      SELECT a.action, a.target_type, a.target_id, a.detail, u.name AS actor_name, a.created_at
      FROM audit_log a
      LEFT JOIN users u ON u.id = a.actor_id
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 50
    `;
    return {
      ok: true,
      items: rows.map((row) => {
        const detail = row.detail ?? {};
        const email = typeof detail.email === 'string' ? detail.email : null;
        return {
          t: ms(row.created_at) ?? Date.now(),
          actor: row.actor_name ?? email ?? 'システム',
          action: row.action,
          target: row.target_id,
          detail: typeof detail.note === 'string' ? detail.note : '',
          targetType: row.target_type,
        };
      }),
    };
  });
}
