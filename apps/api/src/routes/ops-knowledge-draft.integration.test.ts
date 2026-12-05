import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearUiRoleCache } from '../auth/ui.js';
import { config } from '../config.js';
import { sql } from '../db.js';
import { ensureAuthorUser } from '../lib/users.js';
import { buildServer } from '../server.js';

/**
 * 運用統合 UI の ⑤下書き保存・承認申請と ⑥差戻しがサーバに残ること（docs/01 Flow C）。
 * 画面だけの状態にすると、再読み込みで編集と差戻し理由が失われる。
 */
let app: FastifyInstance;
const MARK = '【テスト】ops-draft';
const DEV = config.DEV_AUTH_EMAIL.toLowerCase();
const OTHER = 'ops-draft-author@example.com';

interface Draft {
  serverId: string;
  status: string;
  title: string;
  contentHash: string;
  createdAt: number;
  applicant: string;
  reviews: { by: string; result: string; comment: string; checks: boolean[] }[];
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

async function create(extra: Record<string, unknown> = {}): Promise<Draft> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/ops/knowledge',
    payload: { title: `${MARK} 下書き`, steps: ['確認する'], status: 'draft', ...extra },
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { draft: Draft }).draft;
}

function update(id: string, payload: Record<string, unknown>) {
  return app.inject({ method: 'PUT', url: `/api/ops/knowledge/${id}`, payload });
}

function sendBack(id: string, payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: `/api/ops/knowledge/${id}/return`, payload });
}

async function listed(id: string): Promise<Draft | undefined> {
  const response = await app.inject({ method: 'GET', url: '/api/ops/knowledge' });
  return (response.json() as { drafts: Draft[] }).drafts.find((d) => d.serverId === id);
}

async function othersRow(status: string): Promise<string> {
  const authorId = await ensureAuthorUser(OTHER, '別の担当者');
  const rows = await sql<{ id: string }[]>`
    INSERT INTO knowledge (
      kb_no, title, symptom, cause, steps, keywords, status, version, author_id, author_email
    ) VALUES (
      ${`KB-D-${Math.random().toString(36).slice(2, 10)}`}, ${`${MARK} 他人の行`}, '症状', '原因',
      '手順', ARRAY['kw'], ${status}, 1, ${authorId}, ${OTHER}
    ) RETURNING id
  `;
  return String(rows[0]?.id);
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

describe('下書き保存と承認申請', () => {
  it('下書きとして作成し、編集を伏せ字で保存して、承認申請できる', async () => {
    const draft = await create();
    expect(draft.status).toBe('draft');
    expect(draft.createdAt).toBeGreaterThan(0);

    const saved = await update(draft.serverId, {
      title: `${MARK} 編集後`,
      symptom: '連絡先 taro@example.com',
      steps: ['手順を直した'],
      status: 'draft',
    });
    expect(saved.statusCode).toBe(200);
    const after = await listed(draft.serverId);
    expect(after?.title).toBe(`${MARK} 編集後`);
    expect(JSON.stringify(after)).not.toContain('taro@example.com');
    expect(after?.contentHash).not.toBe(draft.contentHash);

    const submitted = await update(draft.serverId, {
      title: `${MARK} 編集後`,
      steps: ['手順を直した'],
      status: 'pending',
    });
    expect(submitted.statusCode).toBe(200);
    expect((await listed(draft.serverId))?.status).toBe('review');
  });

  it('他人の下書きは書き換えられない（403）', async () => {
    const id = await othersRow('draft');
    const response = await update(id, { title: `${MARK} 改ざん`, steps: ['x'], status: 'pending' });
    expect(response.statusCode).toBe(403);
  });

  it('承認待ちの本文は書き換えられない（409。承認者が見た本文を保つ）', async () => {
    const draft = await create({ status: 'pending' });
    const response = await update(draft.serverId, {
      title: `${MARK} 申請後の差し替え`,
      steps: ['x'],
      status: 'pending',
    });
    expect(response.statusCode).toBe(409);
  });

  it('status を省略した保存は受け付けない（400。保存が申請にならないように）', async () => {
    const draft = await create();
    const response = await update(draft.serverId, { title: `${MARK} 省略`, steps: ['x'] });
    expect(response.statusCode).toBe(400);
    expect((await listed(draft.serverId))?.status).toBe('draft');
  });

  it('差し戻された自分の下書きは、保存して再申請できる', async () => {
    const draft = await create({ status: 'pending' });
    // 自分の申請は自分で差し戻せないため、差戻し後の状態は直接作る。
    await sql`UPDATE knowledge SET status = 'rejected' WHERE id = ${draft.serverId}`;
    expect((await listed(draft.serverId))?.status).toBe('returned');

    for (const status of ['draft', 'pending']) {
      const response = await update(draft.serverId, {
        title: `${MARK} 差戻し対応`,
        steps: ['適用範囲を明記した'],
        status,
      });
      expect(response.statusCode).toBe(200);
    }
    expect((await listed(draft.serverId))?.status).toBe('review');
  });

  it('公開済みの行は書き換えられない（409）', async () => {
    const draft = await create();
    await sql`UPDATE knowledge SET status = 'approved' WHERE id = ${draft.serverId}`;
    const response = await update(draft.serverId, {
      title: `${MARK} 公開後`,
      steps: ['x'],
      status: 'draft',
    });
    expect(response.statusCode).toBe(409);
  });
});

describe('差戻し', () => {
  it('理由つきで差し戻すと、再読み込み後も理由が残り、作成者は再申請できる', async () => {
    const id = await othersRow('pending');
    const response = await sendBack(id, {
      comment: '適用範囲を明記してください',
      checklist: { reproducible: true, noSecrets: true, noBlame: true, scopeClear: false },
    });
    expect(response.statusCode).toBe(200);
    const row = await listed(id);
    expect(row?.status).toBe('returned');
    expect(row?.applicant).toBe(OTHER);
    expect(row?.reviews.at(-1)).toMatchObject({
      result: '差戻し',
      comment: '適用範囲を明記してください',
      checks: [true, true, true, false],
    });
  });

  it('理由が無い差戻しは 400', async () => {
    const id = await othersRow('pending');
    expect((await sendBack(id, { comment: '  ' })).statusCode).toBe(400);
  });

  it('承認待ちでない行は差し戻せない（409）', async () => {
    const id = await othersRow('draft');
    expect((await sendBack(id, { comment: '理由' })).statusCode).toBe(409);
  });

  it('自分の申請は差し戻せない（403）', async () => {
    const draft = await create({ status: 'pending' });
    expect((await sendBack(draft.serverId, { comment: '理由' })).statusCode).toBe(403);
  });

  it('承認者でない人は差し戻せない（403）', async () => {
    const id = await othersRow('pending');
    await devRoles(['helpdesk']);
    try {
      expect((await sendBack(id, { comment: '理由' })).statusCode).toBe(403);
    } finally {
      await devRoles(['approver', 'helpdesk']);
    }
  });
});
