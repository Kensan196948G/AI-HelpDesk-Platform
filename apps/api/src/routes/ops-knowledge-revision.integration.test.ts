import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearUiRoleCache } from '../auth/ui.js';
import { config } from '../config.js';
import { sql } from '../db.js';
import { assertNotRevisionDraft } from '../lib/knowledge-revisions.js';
import { findApprovedKnowledge } from '../lib/knowledge-search.js';
import { ensureAuthorUser } from '../lib/users.js';
import { buildServer } from '../server.js';

/**
 * 「改訂」の下書きは、承認すると対象の KB の同じ番号の新しい版になる。
 * 承認されるまでは、直前の版が AI の根拠のまま残る。
 */
let app: FastifyInstance;
const MARK = '【テスト】ops-revision';
const DEV = config.DEV_AUTH_EMAIL.toLowerCase();
const TERM = 'ペンギン裁断機';
const CHECKLIST = { reproducible: true, noSecrets: true, noBlame: true, scopeClear: true };

interface UiDraft {
  id: string;
  serverId: string;
  target: string | null;
  targetServerId: string | null;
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

const random = () => Math.random().toString(36).slice(2, 10);

/** 承認済みの対象（作成者・承認者は別人）。 */
async function approvedTarget(): Promise<{ id: string; kbNo: string }> {
  const author = await ensureAuthorUser('ops-rev-author@example.com', '作成者');
  const approver = await ensureAuthorUser('ops-rev-approver@example.com', '承認者');
  const kbNo = `KB-R-${random()}`;
  const rows = await sql<{ id: string }[]>`
    INSERT INTO knowledge (
      kb_no, title, symptom, cause, steps, keywords, status, version,
      author_id, approver_id, approved_at
    ) VALUES (
      ${kbNo}, ${`${MARK} 旧版`}, '症状', '原因', '旧手順', ARRAY[${TERM}], 'approved', 1,
      ${author}, ${approver}, now()
    ) RETURNING id
  `;
  return { id: String(rows[0]?.id), kbNo };
}

/** DEV が作成した下書き。 */
async function ownDraft(): Promise<{ id: string; kbNo: string }> {
  const dev = await ensureAuthorUser(DEV, 'テスト実行者');
  const kbNo = `KB-R-${random()}`;
  const rows = await sql<{ id: string }[]>`
    INSERT INTO knowledge (
      kb_no, title, symptom, cause, steps, keywords, status, version, author_id, author_email
    ) VALUES (
      ${kbNo}, ${`${MARK} 下書き`}, '症状', '原因', '手順', ARRAY[${TERM}], 'draft', 1, ${dev}, ${DEV}
    ) RETURNING id
  `;
  return { id: String(rows[0]?.id), kbNo };
}

function save(id: string, status: 'draft' | 'pending', targetId?: string | null) {
  return app.inject({
    method: 'PUT',
    url: `/api/ops/knowledge/${id}`,
    payload: {
      title: `${MARK} 新版`,
      symptom: '症状',
      cause: '原因',
      steps: ['新手順'],
      keywords: [TERM],
      category: 'other',
      status,
      ...(targetId === undefined ? {} : { targetId }),
    },
  });
}

/** 改訂を申請し、承認者（DEV）が別人の申請として承認できる状態にする。 */
async function submittedRevision(targetId: string) {
  const draft = await ownDraft();
  const res = await save(draft.id, 'pending', targetId);
  expect(res.statusCode).toBe(200);
  const other = await ensureAuthorUser('ops-rev-other@example.com', '別の作成者');
  await sql`
    UPDATE knowledge SET author_id = ${other}, author_email = 'ops-rev-other@example.com'
    WHERE id = ${draft.id}
  `;
  return { ...draft, ui: (res.json() as { draft: UiDraft }).draft };
}

function approve(id: string, contentHash: string, targetId?: string | null) {
  return app.inject({
    method: 'POST',
    url: `/api/ops/knowledge/${id}/approve`,
    payload: {
      contentHash,
      checklist: CHECKLIST,
      ...(targetId === undefined ? {} : { targetId }),
    },
  });
}

async function evidence(id: string) {
  const found = await findApprovedKnowledge(sql, `${TERM}が動きません`, [TERM]);
  return found.find((k) => k.id === id);
}

async function listed() {
  const res = await app.inject({ method: 'GET', url: '/api/ops/knowledge' });
  return res.json() as { drafts: UiDraft[]; approved: { serverId: string; version: string }[] };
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

describe('改訂の下書き', () => {
  it('承認すると対象が同じ番号の新しい版になり、それまでは旧版が根拠に残る', async () => {
    const target = await approvedTarget();
    const draft = await submittedRevision(target.id);
    expect(draft.ui).toMatchObject({ target: target.kbNo, targetServerId: target.id });
    expect((await evidence(target.id))?.steps).toBe('旧手順');

    const res = await approve(draft.id, draft.ui.contentHash, target.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().kb).toMatchObject({ id: target.kbNo, serverId: target.id, version: '2.0' });

    expect(await evidence(target.id)).toMatchObject({ steps: '新手順', version: 2 });
    expect(await evidence(draft.id)).toBeUndefined();
    const list = await listed();
    expect(list.drafts.some((d) => d.serverId === draft.id)).toBe(false);
    expect(list.approved.some((k) => k.serverId === draft.id)).toBe(false);
    const [record] = await sql<{ previous: { version: number; steps: string } }[]>`
      SELECT previous FROM knowledge_revisions WHERE draft_id = ${draft.id}
    `;
    expect(record?.previous).toMatchObject({ version: 1, steps: '旧手順' });
    // 反映済みの下書きは、保存し直しても二度目の公開にならない。
    expect((await approve(draft.id, draft.ui.contentHash, target.id)).statusCode).toBe(409);
  });

  it('反映済みの下書きは書き換えられない（409）', async () => {
    const target = await approvedTarget();
    const draft = await ownDraft();
    await sql`
      INSERT INTO knowledge_revisions (draft_id, target_id, base_version, applied_at)
      VALUES (${draft.id}, ${target.id}, 1, now())
    `;
    expect((await save(draft.id, 'pending')).statusCode).toBe(409);
  });

  it('確認した改訂対象と一致しなければ承認しない（409）', async () => {
    const target = await approvedTarget();
    const draft = await submittedRevision(target.id);
    expect((await approve(draft.id, draft.ui.contentHash)).statusCode).toBe(409);
    expect((await evidence(target.id))?.steps).toBe('旧手順');
  });

  it('下書きの後に対象の版が進んでいたら上書きしない（409）', async () => {
    const target = await approvedTarget();
    const first = await submittedRevision(target.id);
    const second = await submittedRevision(target.id);
    expect((await approve(first.id, first.ui.contentHash, target.id)).statusCode).toBe(200);
    const res = await approve(second.id, second.ui.contentHash, target.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('KB_REVISION_TARGET_CHANGED');
  });

  it('アーカイブ済みは改訂対象にできず、null で新規に戻せる', async () => {
    const target = await approvedTarget();
    const draft = await ownDraft();
    expect((await save(draft.id, 'draft', target.id)).statusCode).toBe(200);
    // 省略は対象を変えない。
    expect((await save(draft.id, 'draft')).json().draft.target).toBe(target.kbNo);
    expect((await save(draft.id, 'draft', null)).json().draft.target).toBeNull();
    await sql`INSERT INTO knowledge_archives (knowledge_id, archived_by) VALUES (${target.id}, ${DEV})`;
    expect((await save(draft.id, 'draft', target.id)).statusCode).toBe(409);
  });

  it('旧画面の経路は改訂の下書きを扱わない', async () => {
    const target = await approvedTarget();
    const draft = await ownDraft();
    await expect(assertNotRevisionDraft(sql, draft.id)).resolves.toBeUndefined();
    expect((await save(draft.id, 'draft', target.id)).statusCode).toBe(200);
    await expect(assertNotRevisionDraft(sql, draft.id)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('保存し直しても基準の版は進まず、差戻し後の保存で進む', async () => {
    const target = await approvedTarget();
    const draft = await ownDraft();
    expect((await save(draft.id, 'draft', target.id)).statusCode).toBe(200);
    const other = await submittedRevision(target.id);
    expect((await approve(other.id, other.ui.contentHash, target.id)).statusCode).toBe(200);
    const base = async () => {
      const [row] = await sql<{ base_version: number }[]>`
        SELECT base_version FROM knowledge_revisions WHERE draft_id = ${draft.id}
      `;
      return row?.base_version;
    };
    expect((await save(draft.id, 'draft', target.id)).statusCode).toBe(200);
    expect(await base()).toBe(1);
    await sql`UPDATE knowledge SET status = 'rejected' WHERE id = ${draft.id}`;
    expect((await save(draft.id, 'draft', target.id)).statusCode).toBe(200);
    expect(await base()).toBe(2);
  });

  it('旧画面の ui-sync は改訂の下書きを扱わず、承認待ち一覧にも出さない', async () => {
    const target = await approvedTarget();
    const draft = await ownDraft();
    const clientRef = `ops-rev-${random()}`;
    await sql`UPDATE knowledge SET client_ref = ${clientRef} WHERE id = ${draft.id}`;
    const pendingIds = async () => {
      const res = await app.inject({ method: 'GET', url: '/api/knowledge/pending' });
      expect(res.statusCode).toBe(200);
      return (res.json() as { items: { id: string }[] }).items.map((item) => item.id);
    };
    expect(await pendingIds()).toContain(draft.id);
    expect((await save(draft.id, 'pending', target.id)).statusCode).toBe(200);
    expect(await pendingIds()).not.toContain(draft.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/knowledge/ui-sync',
      payload: {
        clientRef,
        status: 'pending',
        title: `${MARK} 旧画面`,
        symptom: '症状',
        cause: '原因',
        steps: '手順',
        keywords: [TERM],
      },
    });
    expect(res.statusCode).toBe(409);
    const [row] = await sql<
      { title: string }[]
    >`SELECT title FROM knowledge WHERE id = ${draft.id}`;
    expect(row?.title).toBe(`${MARK} 新版`);
  });
});
