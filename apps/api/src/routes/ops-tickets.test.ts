import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../db.js';
import { buildServer } from '../server.js';
import { toUiTicket } from './ops-tickets.js';

/**
 * 運用統合 UI の受付チケット（docs/100 P2）。
 * 受付 → 一覧 → 状態更新（引継ぎ）→ 画面の初期状態、までを実 DB で確認する。
 */
let app: FastifyInstance;
const MARK = '【テスト】ops-tickets';

beforeAll(async () => {
  app = await buildServer({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await sql`DELETE FROM ops_tickets WHERE subject LIKE ${`${MARK}%`}`;
  await app.close();
});

describe('受付チケット API', () => {
  it('受付を作成し、番号と実 ID を返す', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ops/tickets',
      payload: {
        subject: `${MARK} VPNにつながらない`,
        body: '今朝から社外からVPNに接続できません。',
        category: 'network',
        urgency: '高',
        impact: '個人',
        channel: '電話',
        requester: 'テスト 太郎',
        priority: 'P2',
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { ticket: { id: string; serverId: string; status: string } };
    expect(body.ticket.id).toMatch(/^OPS-\d{4,}$/);
    expect(body.ticket.serverId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.ticket.status).toBe('ai');
  });

  it('セキュリティ事象の受付は、その時点で引継ぎ済みになり、再読み込み後も区分が残る', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ops/tickets',
      payload: {
        subject: `${MARK} 不審なメールを開いてしまった`,
        body: '添付ファイルをクリックしました。',
        category: 'mail',
        security: true,
      },
    });
    expect(response.statusCode).toBe(200);
    const { serverId } = (response.json() as { ticket: { serverId: string } }).ticket;
    const list = await app.inject({ method: 'GET', url: '/api/ops/tickets' });
    const saved = (
      list.json() as {
        tickets: {
          serverId: string;
          status: string;
          cat: string;
          sec: string | null;
          escalatedAt: number | null;
          aiLog: { role: string; text: string }[];
        }[];
      }
    ).tickets.find((t) => t.serverId === serverId);
    expect(saved).toMatchObject({ status: 'escalated', cat: 'security', sec: 'high' });
    expect(saved?.escalatedAt).toBeTruthy();
    expect(saved?.aiLog.some((m) => m.text.includes('セキュリティ事象を検知'))).toBe(true);

    // 画面は初動手順の表示後に引継ぎを保存する。会話の引継ぎ行は 1 件のまま。
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/ops/tickets/${serverId}`,
      payload: { status: 'escalated', note: '自動エスカレーション' },
    });
    expect(patched.statusCode).toBe(200);
    const after = await app.inject({ method: 'GET', url: '/api/ops/tickets' });
    const ticket = (
      after.json() as {
        tickets: { serverId: string; escalatedAt: number; aiLog: { text: string }[] }[];
      }
    ).tickets.find((t) => t.serverId === serverId);
    expect(ticket?.escalatedAt).toBe(saved?.escalatedAt);
    expect(ticket?.aiLog.filter((m) => m.text.includes('人間の担当者へ引継ぎ'))).toHaveLength(1);
  });

  it.each(['claim', 'resolve'] as const)(
    '担当者の %s の後に遅れて届く引継ぎは、状態を戻さない',
    async (action) => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/ops/tickets',
        payload: { subject: `${MARK} 遅延引継ぎ ${action}`, body: '合成データ' },
      });
      const { serverId } = (created.json() as { ticket: { serverId: string } }).ticket;
      const advanced = await app.inject({
        method: 'POST',
        url: `/api/ops/tickets/${serverId}/${action}`,
        payload: action === 'claim' ? {} : { cause: '原因', steps: ['対処'] },
      });
      expect(advanced.statusCode).toBe(200);
      const status = action === 'claim' ? 'in_progress' : 'resolved';

      const late = await app.inject({
        method: 'PATCH',
        url: `/api/ops/tickets/${serverId}`,
        payload: { status: 'escalated', note: '遅れた自動引継ぎ' },
      });
      expect(late.statusCode).toBe(200);
      expect((late.json() as { ticket: { status: string } }).ticket.status).toBe(status);

      const list = await app.inject({ method: 'GET', url: '/api/ops/tickets' });
      const saved = (
        list.json() as {
          tickets: { serverId: string; status: string; aiLog: { text: string }[] }[];
        }
      ).tickets.find((t) => t.serverId === serverId);
      expect(saved?.status).toBe(status);
      expect(saved?.aiLog.some((m) => m.text.includes('遅れた自動引継ぎ'))).toBe(false);
    },
  );

  it('一覧に自分の受付が並ぶ', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/ops/tickets' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { scope: string; tickets: { subject: string }[] };
    expect(body.scope).toBe('all');
    expect(body.tickets.some((t) => t.subject.startsWith(MARK))).toBe(true);
  });

  it('引継ぎ（escalated）へ更新でき、監査に残る', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/tickets',
      payload: {
        subject: `${MARK} 印刷できない`,
        body: 'プリンタにジョブが送れません。',
        category: 'device',
      },
    });
    const ticket = (created.json() as { ticket: { serverId: string; id: string } }).ticket;
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/ops/tickets/${ticket.serverId}`,
      payload: { status: 'escalated', note: '受入テスト' },
    });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as { ticket: { status: string } }).ticket.status).toBe('escalated');

    const rows = await sql<{ action: string }[]>`
      SELECT action FROM audit_log
      WHERE target_id = ${ticket.id} AND action = 'ops.ticket.status'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(rows.length).toBe(1);
  });

  it('引継ぎ後に担当開始・解決記録を登録し、監査に残る（P3）', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/tickets',
      payload: {
        subject: `${MARK} Wi-Fiが切れる`,
        body: '会議室でWi-Fiが頻繁に切れます。',
        category: 'network',
      },
    });
    const ticket = (created.json() as { ticket: { serverId: string; id: string } }).ticket;
    await app.inject({
      method: 'PATCH',
      url: `/api/ops/tickets/${ticket.serverId}`,
      payload: { status: 'escalated', note: '引継ぎ' },
    });
    const claim = await app.inject({
      method: 'POST',
      url: `/api/ops/tickets/${ticket.serverId}/claim`,
      payload: { assignee: 'テスト担当' },
    });
    expect(claim.statusCode).toBe(200);
    const claimed = (claim.json() as { ticket: { status: string; assignee: string } }).ticket;
    expect(claimed.status).toBe('in_progress');
    expect(claimed.assignee).toBe('テスト担当');

    const resolve = await app.inject({
      method: 'POST',
      url: `/api/ops/tickets/${ticket.serverId}/resolve`,
      payload: {
        cause: 'アクセスポイントのチャネル干渉',
        steps: ['チャネルを変更', '再接続を確認'],
        minutes: 15,
        note: '再発なし',
      },
    });
    expect(resolve.statusCode).toBe(200);
    const resolved = (
      resolve.json() as {
        ticket: { status: string; resolution: { cause: string; steps: string[]; minutes: number } };
      }
    ).ticket;
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolution.cause).toBe('アクセスポイントのチャネル干渉');
    expect(resolved.resolution.steps).toHaveLength(2);
    expect(resolved.resolution.minutes).toBe(15);

    // 二重解決は 409。
    const again = await app.inject({
      method: 'POST',
      url: `/api/ops/tickets/${ticket.serverId}/resolve`,
      payload: { cause: '再実行', steps: ['x'] },
    });
    expect(again.statusCode).toBe(409);

    const rows = await sql<{ action: string }[]>`
      SELECT action FROM audit_log
      WHERE target_id = ${ticket.id} AND action IN ('ops.ticket.claim', 'ops.ticket.resolve')
    `;
    expect(rows.map((r) => r.action).sort()).toEqual(['ops.ticket.claim', 'ops.ticket.resolve']);
  });

  it('AI 一次対応を実行し、回答をチケットへ残す（鍵が無ければフォールバック）', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/tickets',
      payload: {
        subject: `${MARK} VPNにつながらない`,
        body: '今朝からVPNに接続できません。再起動は試しました。',
        category: 'network',
      },
    });
    const ticket = (created.json() as { ticket: { serverId: string } }).ticket;
    const ai = await app.inject({
      method: 'POST',
      url: `/api/ops/tickets/${ticket.serverId}/ai`,
    });
    expect(ai.statusCode).toBe(200);
    const body = ai.json() as { answer: string; provider: string };
    expect(body.answer.length).toBeGreaterThan(0);
    expect(['deepseek', 'fallback']).toContain(body.provider);
  });

  it('存在しない ID は 404、AI 用の ID 形式違反は 400', async () => {
    const notFound = await app.inject({
      method: 'PATCH',
      url: '/api/ops/tickets/00000000-0000-4000-8000-000000000000',
      payload: { status: 'escalated' },
    });
    expect(notFound.statusCode).toBe(404);
    const bad = await app.inject({
      method: 'PATCH',
      url: '/api/ops/tickets/not-a-uuid',
      payload: { status: 'escalated' },
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe('会話ログ（P8a）', () => {
  it('受付とAI回答がチケットの会話として残り、再取得でも消えない', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/tickets',
      payload: {
        subject: `${MARK} 会話ログ`,
        body: '会話が残るか確認します。',
        category: 'other',
      },
    });
    const ticket = (created.json() as { ticket: { serverId: string; id: string } }).ticket;
    const ai = await app.inject({ method: 'POST', url: `/api/ops/tickets/${ticket.serverId}/ai` });
    expect(ai.statusCode).toBe(200);

    const list = await app.inject({ method: 'GET', url: '/api/ops/tickets' });
    const items = (
      list.json() as { tickets: { id: string; aiLog: { role: string; text: string }[] }[] }
    ).tickets;
    const found = items.find((t) => t.id === ticket.id);
    expect(found).toBeTruthy();
    const roles = (found as { aiLog: { role: string }[] }).aiLog.map((m) => m.role);
    expect(roles[0]).toBe('sys');
    expect(roles).toContain('user');
    expect(roles).toContain('ai');
    const aiText = (found as { aiLog: { role: string; text: string }[] }).aiLog.find(
      (m) => m.role === 'ai',
    );
    expect((aiText?.text ?? '').length).toBeGreaterThan(0);
  });
});

describe('③ リモート対応の準備（P12）', () => {
  it('引継ぎ後のチケットに解決セッションを作り、再実行では再利用する', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/tickets',
      payload: {
        subject: `${MARK} リモート準備`,
        body: 'VPNにつながらないので遠隔で見てほしい。',
        category: 'network',
      },
    });
    const ticket = (created.json() as { ticket: { serverId: string; id: string } }).ticket;

    // 引継ぎ前は準備できない（409）。
    const early = await app.inject({
      method: 'POST',
      url: `/api/ops/tickets/${ticket.serverId}/remote-session`,
    });
    expect(early.statusCode).toBe(409);

    await app.inject({
      method: 'PATCH',
      url: `/api/ops/tickets/${ticket.serverId}`,
      payload: { status: 'escalated', note: '引継ぎ' },
    });
    // 緊急停止中は準備できない。
    await sql`UPDATE ops_estop SET active = true WHERE id = 1`;
    try {
      const stopped = await app.inject({
        method: 'POST',
        url: `/api/ops/tickets/${ticket.serverId}/remote-session`,
      });
      expect(stopped.statusCode, stopped.body).toBe(409);
      expect((stopped.json() as { error: { code: string } }).error.code).toBe('ESTOP_ACTIVE');
    } finally {
      await sql`UPDATE ops_estop SET active = false WHERE id = 1`;
    }

    const first = await app.inject({
      method: 'POST',
      url: `/api/ops/tickets/${ticket.serverId}/remote-session`,
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as { sessionId: string; caseId: string; reused: boolean };
    expect(firstBody.caseId).toBe(ticket.id);
    expect(firstBody.reused).toBe(false);

    const second = await app.inject({
      method: 'POST',
      url: `/api/ops/tickets/${ticket.serverId}/remote-session`,
    });
    const secondBody = second.json() as { sessionId: string; reused: boolean };
    expect(secondBody.sessionId).toBe(firstBody.sessionId);
    expect(secondBody.reused).toBe(true);

    const rows = await sql<{ status: string; case_id: string }[]>`
      SELECT status, case_id FROM resolution_sessions WHERE id = ${firstBody.sessionId}
    `;
    expect(rows[0]?.status).toBe('escalated');
    expect(rows[0]?.case_id).toBe(ticket.id);
  });
});

describe('② 追加質問（P9）', () => {
  it('追加の質問に回答し、会話へ1往復を足す', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/tickets',
      payload: {
        subject: `${MARK} 追加質問`,
        body: 'VPNにつながりません。',
        category: 'network',
      },
    });
    const ticket = (created.json() as { ticket: { serverId: string; id: string } }).ticket;
    const ask = await app.inject({
      method: 'POST',
      url: `/api/ops/tickets/${ticket.serverId}/ask`,
      payload: { text: '自宅回線でも同じですか？' },
    });
    expect(ask.statusCode).toBe(200);
    const answer = ask.json() as { answer: string; provider: string };
    expect(answer.answer.length).toBeGreaterThan(0);
    expect(['deepseek', 'fallback']).toContain(answer.provider);

    const list = await app.inject({ method: 'GET', url: '/api/ops/tickets' });
    const items = (
      list.json() as { tickets: { id: string; aiLog: { role: string; text: string }[] }[] }
    ).tickets;
    const found = items.find((t) => t.id === ticket.id);
    const log = (found as { aiLog: { role: string; text: string }[] }).aiLog;
    expect(log.some((m) => m.role === 'user' && m.text.includes('自宅回線'))).toBe(true);
    expect(log.filter((m) => m.role === 'ai').length).toBeGreaterThanOrEqual(1);
  });
});

describe('PC基本情報（P8b）', () => {
  it('受付時に取得した PC 情報を保存して返す', async () => {
    const pc = {
      br: {
        os: 'Windows 11',
        browser: 'Firefox',
        cores: 8,
        mem: 16,
        screen: '1920×1080',
        online: true,
      },
      at: Date.now(),
    };
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/tickets',
      payload: {
        subject: `${MARK} PC情報つき`,
        body: 'PC情報を添えて受付します。',
        category: 'device',
        pc,
      },
    });
    expect(created.statusCode).toBe(200);
    const ticket = created.json() as { ticket: { id: string; pc: { br: { os: string } } | null } };
    expect(ticket.ticket.pc?.br.os).toBe('Windows 11');

    const list = await app.inject({ method: 'GET', url: '/api/ops/tickets' });
    const items = (list.json() as { tickets: { id: string; pc: unknown }[] }).tickets;
    const found = items.find((t) => t.id === ticket.ticket.id);
    expect(found?.pc).toBeTruthy();
  });

  it('ブラウザ情報の取り込み（/api/device/browser）が成立する', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/device/browser',
      payload: {
        deviceId: `ops-test-${Date.now()}`,
        platform: 'Win32',
        os: 'Windows 11',
        hardware: { cpuCores: 8, deviceMemoryGB: 16, screen: { width: 1920, height: 1080 } },
        browser: { name: 'Firefox', userAgent: 'Mozilla/5.0', languages: ['ja'] },
        collectedAt: new Date().toISOString(),
      },
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { ok: boolean }).ok).toBe(true);
  });
});

describe('画面へ渡す形', () => {
  it('画面が使う配列と項目を補う', () => {
    const dto = toUiTicket({
      id: '11111111-1111-4111-8111-111111111111',
      tkt_no: 'OPS-1001',
      requester_email: 'a@example.com',
      requester_name: null,
      requester_label: 'テスト 太郎',
      channel: '電話',
      category: 'network',
      subject: 'VPN',
      body: 'つながらない',
      urgency: '高',
      impact: '個人',
      priority: 'P2',
      signal: 'red',
      status: 'ai',
      ai_answer: null,
      ai_sources: [],
      ai_provider: null,
      ai_model: null,
      created_at: new Date('2026-11-11T00:00:00Z'),
      updated_at: new Date('2026-11-11T00:00:00Z'),
      resolved_at: null,
    });
    expect(dto.id).toBe('OPS-1001');
    expect(dto.requester).toBe('テスト 太郎');
    expect(dto.sec).toBe('high');
    expect(dto.aiLog).toEqual([]);
    expect(dto.history).toEqual([]);
    expect(typeof dto.createdAt).toBe('number');
  });
});
