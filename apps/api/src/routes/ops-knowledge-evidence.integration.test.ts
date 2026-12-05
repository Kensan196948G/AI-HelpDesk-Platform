import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearUiRoleCache } from '../auth/ui.js';
import { config } from '../config.js';
import { sql } from '../db.js';
import { knowledgeContentHash } from '../domain/knowledge-content.js';
import { findApprovedKnowledge } from '../lib/knowledge-search.js';
import { ensureAuthorUser } from '../lib/users.js';
import { buildServer } from '../server.js';

/**
 * 運用統合 UI で承認したナレッジが、次の相談の AI 根拠になること（docs/01 Flow C、docs/64）と、
 * 承認の条件（チェックリスト・本文指紋・職務分離・伏せ字）をサーバが守ることを実 DB で確認する。
 */
let app: FastifyInstance;
const MARK = '【テスト】ops-evidence';
const DEV = config.DEV_AUTH_EMAIL.toLowerCase();
const OTHER = 'ops-evidence-author@example.com';
const CHECKLIST = { reproducible: true, noSecrets: true, noBlame: true, scopeClear: true };
// 他の KB と競合しない語。findApprovedKnowledge は keywords の一致を最優先する。
const TERM = 'ゼブラ複合機';

interface Draft {
  serverId: string;
  id: string;
  status: string;
  contentHash: string;
}

async function devRoles(roles: string[]): Promise<void> {
  const id = await ensureAuthorUser(DEV, 'テスト実行者');
  await sql`DELETE FROM user_roles WHERE user_id = ${id} AND role IN ('approver', 'helpdesk')`;
  for (const role of roles) {
    await sql`
      INSERT INTO user_roles (user_id, role, source) VALUES (${id}, ${role}, 'manual')
      ON CONFLICT (user_id, role) DO NOTHING
    `;
  }
  clearUiRoleCache();
}

async function createDraft(payload: Record<string, unknown>): Promise<Draft> {
  const response = await app.inject({ method: 'POST', url: '/api/ops/knowledge', payload });
  expect(response.statusCode).toBe(200);
  return (response.json() as { draft: Draft }).draft;
}

/** 別のアカウントが作成者の承認待ち行を作る。 */
async function othersPending(
  title: string,
  options: { authorId?: boolean; authorEmail?: boolean } = { authorId: true, authorEmail: true },
  author = OTHER,
): Promise<{ id: string; hash: string }> {
  const authorId = options.authorId ? await ensureAuthorUser(author, '別の担当者') : null;
  const email = options.authorEmail ? author : null;
  const rows = await sql<any[]>`
    INSERT INTO knowledge (
      kb_no, title, symptom, cause, steps, keywords, status, version,
      author_id, author_email, category
    ) VALUES (
      ${`KB-T-${Math.random().toString(36).slice(2, 10)}`}, ${`${MARK} ${title}`},
      '印刷できない', '設定の不整合', '再起動する', ARRAY[${TERM}], 'pending', 1,
      ${authorId}, ${email}, 'device'
    ) RETURNING *
  `;
  return { id: String(rows[0].id), hash: knowledgeContentHash(rows[0]) };
}

function approve(id: string, payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: `/api/ops/knowledge/${id}/approve`, payload });
}

async function evidenceIds(): Promise<string[]> {
  const rows = await findApprovedKnowledge(sql, `${TERM}で印刷できません`, [TERM]);
  return rows.map((row) => row.id);
}

beforeAll(async () => {
  app = await buildServer({ logger: false });
  await app.ready();
  await devRoles(['approver', 'helpdesk']);
});

afterAll(async () => {
  await sql`DELETE FROM knowledge WHERE title LIKE ${`${MARK}%`}`;
  await devRoles([]);
  await app.close();
});

describe('下書きの保存', () => {
  it('本文を伏せ字にし、作成者のアカウントを記録する', async () => {
    const draft = await createDraft({
      title: `${MARK} 伏せ字`,
      symptom: '連絡先は taro@example.com、電話 090-1234-5678',
      cause: 'パスワード: Secret123! を共有した',
      steps: ['IP 192.168.10.25 を確認する'],
    });
    const rows = await sql<any[]>`SELECT * FROM knowledge WHERE id = ${draft.serverId}`;
    const stored = [rows[0].symptom, rows[0].cause, rows[0].steps].join('\n');
    for (const secret of ['taro@example.com', '090-1234-5678', 'Secret123!', '192.168.10.25']) {
      expect(stored).not.toContain(secret);
    }
    expect(rows[0].author_id).toBeTruthy();
    expect(rows[0].author_email).toBe(DEV);
  });
});

describe('承認と AI の根拠', () => {
  it('別の担当者の下書きを承認すると、次の相談の AI 根拠になる', async () => {
    const row = await othersPending('根拠になる');
    expect(await evidenceIds()).not.toContain(row.id);

    const response = await approve(row.id, { checklist: CHECKLIST, contentHash: row.hash });
    expect(response.statusCode).toBe(200);

    expect(await evidenceIds()).toContain(row.id);
    const reviews = await sql<any[]>`
      SELECT decision, published_version FROM knowledge_reviews WHERE knowledge_id = ${row.id}
    `;
    expect(reviews).toHaveLength(1);
    expect(reviews[0].decision).toBe('approved');
  });

  it('修正前の ops 下書き（author_id が NULL）も、承認すると根拠になる', async () => {
    const row = await othersPending('旧 ops 行', { authorEmail: true });
    const response = await approve(row.id, { checklist: CHECKLIST, contentHash: row.hash });
    expect(response.statusCode).toBe(200);
    expect(await evidenceIds()).toContain(row.id);
  });

  it('チェックリストが揃わない承認は 400', async () => {
    const row = await othersPending('チェック不足');
    expect((await approve(row.id, { contentHash: row.hash })).statusCode).toBe(400);
    const partial = { ...CHECKLIST, noSecrets: false };
    expect((await approve(row.id, { checklist: partial, contentHash: row.hash })).statusCode).toBe(
      400,
    );
  });

  it('確認後に本文が変わった承認は 409', async () => {
    const row = await othersPending('差し替え');
    await sql`UPDATE knowledge SET steps = '別の手順' WHERE id = ${row.id}`;
    const response = await approve(row.id, { checklist: CHECKLIST, contentHash: row.hash });
    expect(response.statusCode).toBe(409);
  });

  it('作成者のメールが無い行でも、自分が作成者なら承認できない（403）', async () => {
    const row = await othersPending('自分の旧行', { authorId: true }, DEV);
    const response = await approve(row.id, { checklist: CHECKLIST, contentHash: row.hash });
    expect(response.statusCode).toBe(403);
  });

  it('承認待ちでない下書きは承認できない（409）', async () => {
    const row = await othersPending('未申請');
    await sql`UPDATE knowledge SET status = 'draft' WHERE id = ${row.id}`;
    const response = await approve(row.id, { checklist: CHECKLIST, contentHash: row.hash });
    expect(response.statusCode).toBe(409);
  });

  it('一覧は承認に使う本文指紋を返す', async () => {
    const row = await othersPending('指紋');
    const response = await app.inject({ method: 'GET', url: '/api/ops/knowledge' });
    const body = response.json() as { drafts: Draft[] };
    expect(body.drafts.find((d) => d.serverId === row.id)?.contentHash).toBe(row.hash);
  });
});
