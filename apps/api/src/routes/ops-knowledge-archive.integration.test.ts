import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearUiRoleCache } from '../auth/ui.js';
import { config } from '../config.js';
import { sql } from '../db.js';
import { findApprovedKnowledge, listAiUsableRefs } from '../lib/knowledge-search.js';
import { ensureAuthorUser } from '../lib/users.js';
import { buildServer } from '../server.js';

/**
 * ⑦ ナレッジDB の「アーカイブ（AIの回答対象から除外）」と復元がサーバで効くこと。
 */
let app: FastifyInstance;
const MARK = '【テスト】ops-archive';
const DEV = config.DEV_AUTH_EMAIL.toLowerCase();
const TERM = 'キリン製本機';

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

async function row(status: 'approved' | 'pending'): Promise<string> {
  const author = await ensureAuthorUser('ops-archive-author@example.com', '作成者');
  const approver = await ensureAuthorUser('ops-archive-approver@example.com', '承認者');
  const approved = status === 'approved';
  const rows = await sql<{ id: string }[]>`
    INSERT INTO knowledge (
      kb_no, client_ref, title, symptom, cause, steps, keywords, status, version,
      author_id, approver_id, approved_at
    ) VALUES (
      ${`KB-A-${Math.random().toString(36).slice(2, 10)}`},
      ${`ops-archive-${Math.random().toString(36).slice(2, 10)}`},
      ${`${MARK} 対処`}, '症状', '原因', '手順', ARRAY[${TERM}], ${status}, 1,
      ${author}, ${approved ? approver : null}, ${approved ? sql`now()` : null}
    ) RETURNING id
  `;
  return String(rows[0]?.id);
}

function archive(id: string, archived: boolean) {
  return app.inject({
    method: 'POST',
    url: `/api/ops/knowledge/${id}/archive`,
    payload: { archived },
  });
}

async function usable(id: string): Promise<{ search: boolean; refs: number; ui?: string }> {
  const found = await findApprovedKnowledge(sql, `${TERM}が動きません`, [TERM]);
  const refs = await listAiUsableRefs(sql);
  const list = await app.inject({ method: 'GET', url: '/api/ops/knowledge' });
  const body = list.json() as { approved: { serverId: string; status: string }[] };
  return {
    search: found.some((k) => k.id === id),
    refs: refs.count,
    ui: body.approved.find((k) => k.serverId === id)?.status,
  };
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

describe('アーカイブと復元', () => {
  it('アーカイブすると AI の根拠から外れ、復元すると戻る', async () => {
    const id = await row('approved');
    const before = await usable(id);
    expect(before).toMatchObject({ search: true, ui: 'active' });

    expect((await archive(id, true)).statusCode).toBe(200);
    expect((await archive(id, true)).statusCode).toBe(200);
    expect(await usable(id)).toMatchObject({
      search: false,
      refs: before.refs - 1,
      ui: 'archived',
    });

    expect((await archive(id, false)).statusCode).toBe(200);
    expect(await usable(id)).toMatchObject({ search: true, refs: before.refs, ui: 'active' });
  });

  it('承認済みでない行はアーカイブできない（409）', async () => {
    expect((await archive(await row('pending'), true)).statusCode).toBe(409);
  });

  it('承認者でない人はアーカイブも復元もできない（403）', async () => {
    const id = await row('approved');
    expect((await archive(id, true)).statusCode).toBe(200);
    await devRoles(['helpdesk']);
    try {
      expect((await archive(id, true)).statusCode).toBe(403);
      expect((await archive(id, false)).statusCode).toBe(403);
      expect((await usable(id)).search).toBe(false);
    } finally {
      await devRoles(['approver', 'helpdesk']);
    }
  });
});
