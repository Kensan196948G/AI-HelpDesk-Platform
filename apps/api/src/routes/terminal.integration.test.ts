import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUiRoleCache } from '../auth/ui.js';
import { config } from '../config.js';
import { sql } from '../db.js';
import { resetRateLimits } from '../lib/rate-limit.js';
import { buildServer } from '../server.js';

let app: FastifyInstance;
let fetchMock: ReturnType<typeof vi.fn>;
const originalDevEmail = config.DEV_AUTH_EMAIL;
const originalApiKey = config.DEEPSEEK_API_KEY;
const originalIntegrationKey = config.RSP_INTEGRATION_KEY;
const originalRspServiceKey = config.RSP_SERVICE_KEY;

const CASE_A = 'CASE-TERM-A';
const CASE_B = 'CASE-TERM-B';
const CASES = [CASE_A, CASE_B];
const OPERATOR = config.DEV_AUTH_EMAIL;
const STRANGER = 'stranger-terminal@example.com';

function coworkState(caseId: string) {
  return {
    v: 31,
    ui: { user: 'u1', screen: 'home' },
    counters: { case: 1, ticket: 1, prop: 1 },
    cases: [
      {
        id: caseId,
        userId: 'u1',
        chatId: `chat-${caseId}`,
        subject: 'プリンタで印刷できない',
        body: '印刷キューが止まっています。',
        cat: 'device',
        urgency: 'urgent',
        createdAt: '2026-10-26T00:00:00.000Z',
        step: 4,
        pc: {
          state: 'done',
          snap: {
            at: '2026-10-26T00:10:00.000Z',
            device: 'MRK-NB-1000',
            items: [
              { grp: '周辺機器', k: '印刷スプーラ', v: '停止', lv: 'ng' },
              { grp: 'ネットワーク', k: 'IPアドレス', v: '10.1.2.3', lv: 'ok' },
              { grp: '端末', k: 'シリアル番号', v: 'SN123456', lv: 'ok' },
            ],
          },
        },
      },
    ],
    chats: [
      {
        id: `chat-${caseId}`,
        userId: 'u1',
        title: '印刷',
        messages: [{ id: 'm1', kind: 'user', text: '印刷できません' }],
      },
    ],
    tickets: [
      {
        id: `TKT-${caseId}`,
        chatId: `chat-${caseId}`,
        incId: `INC-${caseId}`,
        userId: 'u1',
        status: '受付',
      },
    ],
    proposals: {},
    audit: [],
  };
}

function helpdeskState(caseId: string) {
  return {
    actor: '佐藤 奨太',
    seq: { inc: 9001, draft: 1, kb: 1 },
    tickets: [{ id: `INC-${caseId}`, coworkTicket: `TKT-${caseId}`, status: 'escalated' }],
    drafts: [],
    kb: [],
    audit: [],
  };
}

async function setupClaimedHandover(caseId: string): Promise<string> {
  const putCowork = await app.inject({
    method: 'PUT',
    url: '/api/state/cowork',
    payload: { data: coworkState(caseId) },
  });
  expect(putCowork.statusCode, putCowork.body).toBe(200);
  const putHelpdesk = await app.inject({
    method: 'PUT',
    url: '/api/state/helpdesk',
    payload: { data: helpdeskState(caseId) },
  });
  expect(putHelpdesk.statusCode, putHelpdesk.body).toBe(200);
  const shared = await app.inject({
    method: 'POST',
    url: '/api/case-handovers',
    payload: { caseId },
  });
  expect(shared.statusCode, shared.body).toBe(200);
  const handoverId = shared.json().handover.id as string;
  const claimed = await app.inject({
    method: 'POST',
    url: `/api/case-handovers/${handoverId}/claim`,
    payload: {},
  });
  expect(claimed.statusCode, claimed.body).toBe(200);
  return handoverId;
}

let reportIds: string[] = [];
let knowledgeIds: string[] = [];

/** セッション作成＋AI提案まで進め、記録テスト用の step を用意する（SM-09）。 */
async function createSessionWithStep(
  caseId: string,
): Promise<{ sessionId: string; stepId: string; device: string }> {
  await setupClaimedHandover(caseId);
  const created = await app.inject({
    method: 'POST',
    url: '/api/terminal/sessions',
    payload: { caseId, consent: { screenShare: true, remoteControl: true } },
  });
  expect(created.statusCode, created.body).toBe(200);
  const sessionId = created.json().session.id as string;
  const proposed = await app.inject({
    method: 'POST',
    url: `/api/terminal/sessions/${sessionId}/steps`,
    payload: { intent: 'RSPのコマンド結果を記録する' },
  });
  expect(proposed.statusCode, proposed.body).toBe(200);
  return {
    sessionId,
    stepId: proposed.json().step.id as string,
    device: String(created.json().session.device),
  };
}

beforeAll(async () => {
  app = await buildServer({ logger: false });
  await app.ready();
});

beforeEach(async () => {
  resetRateLimits();
  config.DEV_AUTH_EMAIL = OPERATOR;
  config.DEEPSEEK_API_KEY = 'test-key';
  config.RSP_INTEGRATION_KEY = undefined;
  // SM-09: 既定では RSP のサービスキーを未設定にして、従来どおりの記録経路を保つ。
  config.RSP_SERVICE_KEY = undefined;
  fetchMock = vi.fn(async () => {
    const content = JSON.stringify({
      command: 'Get-Service Spooler | Select-Object Status,Name',
      purpose: '印刷スプーラの状態を確認する',
      risk: 'low',
      verify: 'Status が Running であること',
      rollback: '不要（読み取りのみ）',
      warnings: ['読み取りのみ。変更は行いません。'],
    });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  await sql`DELETE FROM terminal_sessions WHERE case_id IN ${sql(CASES)}`;
  await sql`DELETE FROM case_handovers WHERE case_id IN ${sql(CASES)}`;
  // 試験ごとに作った KB を消す（配列を空にする前に。次の実行の KB 検索へ残さない）。
  for (const id of knowledgeIds) await sql`DELETE FROM knowledge WHERE id = ${id}`;
  reportIds = [];
  knowledgeIds = [];
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await sql`DELETE FROM terminal_sessions WHERE case_id IN ${sql(CASES)}`;
  for (const id of reportIds) await sql`DELETE FROM final_reports WHERE id = ${id}`;
  for (const id of knowledgeIds) await sql`DELETE FROM knowledge WHERE id = ${id}`;
  await sql`DELETE FROM case_handovers WHERE case_id IN ${sql(CASES)}`;
  await sql`DELETE FROM prototype_states WHERE user_email = ${OPERATOR}`;
  config.DEV_AUTH_EMAIL = originalDevEmail;
  config.DEEPSEEK_API_KEY = originalApiKey;
  config.RSP_INTEGRATION_KEY = originalIntegrationKey;
  config.RSP_SERVICE_KEY = originalRspServiceKey;
  await app.close();
});

describe('RSP実行セッション API', () => {
  it('緊急停止中はセッション開始とAI提案を拒否し、記録と終了は受け付ける', async () => {
    const { sessionId, stepId } = await createSessionWithStep(CASE_A);
    await sql`UPDATE ops_estop SET active = true WHERE id = 1`;
    try {
      const proposed = await app.inject({
        method: 'POST',
        url: `/api/terminal/sessions/${sessionId}/steps`,
        payload: { intent: '停止中の提案' },
      });
      expect(proposed.statusCode, proposed.body).toBe(409);
      expect(proposed.json().error.code).toBe('ESTOP_ACTIVE');
      const recorded = await app.inject({
        method: 'POST',
        url: `/api/terminal/steps/${stepId}/record`,
        payload: {
          command: 'Get-Service Spooler',
          output: 'Running',
          outputSource: 'manual',
          exitStatus: 'success',
        },
      });
      expect(recorded.statusCode, recorded.body).toBe(200);
      const closed = await app.inject({
        method: 'POST',
        url: `/api/terminal/sessions/${sessionId}/close`,
        payload: { reason: 'resolved', note: '停止中の終了' },
      });
      expect(closed.statusCode, closed.body).toBe(200);
      const created = await app.inject({
        method: 'POST',
        url: '/api/terminal/sessions',
        payload: { caseId: CASE_A, consent: { screenShare: true, remoteControl: true } },
      });
      expect(created.statusCode, created.body).toBe(409);
      expect(created.json().error.code).toBe('ESTOP_ACTIVE');
    } finally {
      await sql`UPDATE ops_estop SET active = false WHERE id = 1`;
    }
  });

  it('端末記録の下書き → 別の承認者が画面の一覧から承認 → 別の相談者の AI 入力に入る', async () => {
    const approver = 'terminal-kb-approver@example.com';
    const asker = 'terminal-kb-asker@example.com';
    const rows = await sql<{ id: string }[]>`
      INSERT INTO users (email, name, role, password_hash)
      VALUES (${approver}, ${approver}, 'requester', 'access-only$no-login')
      ON CONFLICT (lower(email)) DO UPDATE SET updated_at = now()
      RETURNING id
    `;
    await sql`
      INSERT INTO user_roles (user_id, role, source, granted_by)
      VALUES (${rows[0]?.id ?? ''}, 'approver', 'manual', 'test')
      ON CONFLICT DO NOTHING
    `;
    clearUiRoleCache();

    const { sessionId, stepId } = await createSessionWithStep(CASE_A);
    const recorded = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${stepId}/record`,
      payload: {
        command: 'Restart-Service Spooler',
        output: `  Status Running\n連絡先: user@example.com\n${'出力'.repeat(200)}  `,
        outputSource: 'manual',
        exitStatus: 'success',
        note: 'スプーラが停止していた',
      },
    });
    expect(recorded.statusCode, recorded.body).toBe(200);
    const closed = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/close`,
      payload: { reason: 'resolved', note: '復旧' },
    });
    expect(closed.statusCode, closed.body).toBe(200);
    const draft = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/knowledge-draft`,
      payload: {},
    });
    expect(draft.statusCode, draft.body).toBe(200);
    const knowledge = draft.json().knowledge;
    knowledgeIds.push(knowledge.id);

    try {
      // 承認者（DX 推進部でない）の一覧に申請済みとして出る。
      config.DEV_AUTH_EMAIL = approver;
      const list = await app.inject({ method: 'GET', url: '/api/knowledge/pending' });
      expect(list.statusCode, list.body).toBe(200);
      const item = (list.json().items as Array<Record<string, unknown>>).find(
        (entry) => entry.id === knowledge.id,
      );
      expect(item?.status).toBe('pending');

      // 画面（assist-bridge の ahPendingApprovePayload）が送るのと同じ本文で承認する。
      const approved = await app.inject({
        method: 'POST',
        url: '/api/knowledge/ui-sync',
        payload: {
          clientRef: item?.clientRef,
          status: 'approved',
          title: item?.title,
          symptom: item?.symptom,
          cause: item?.cause,
          steps: item?.steps,
          keywords: item?.keywords,
          contentHash: item?.contentHash,
          comment: '',
          checklist: { reproducible: true, noSecrets: true, noBlame: true, scopeClear: true },
        },
      });
      expect(approved.statusCode, approved.body).toBe(200);
      expect(approved.json().aiUsable).toBe(true);
      expect(approved.json().knowledge.status).toBe('approved');

      // 作成者のセッションからも公開済みと分かる。
      config.DEV_AUTH_EMAIL = OPERATOR;
      const restored = await app.inject({
        method: 'GET',
        url: `/api/terminal/sessions/${sessionId}`,
      });
      expect(restored.json().session.knowledge.status).toBe('approved');

      config.DEV_AUTH_EMAIL = asker;
      resetRateLimits();
      fetchMock.mockClear();
      fetchMock.mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: `手順です。\n根拠: ${knowledge.kbNo}` } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      );
      const answer = await app.inject({
        method: 'POST',
        url: '/api/ai/answer',
        payload: { text: 'プリンタで印刷できないです' },
      });
      expect(answer.statusCode, answer.body).toBe(200);
      const call = fetchMock.mock.calls.at(-1) as unknown as [string, { body: string }];
      const prompt = String(
        (JSON.parse(call[1].body) as { messages: Array<{ role: string; content: string }> })
          .messages[1]?.content,
      );
      expect(prompt).toContain(knowledge.kbNo);
      expect(prompt).toContain('Restart-Service Spooler');
      expect(prompt).not.toContain('user@example.com');
      expect(answer.json().sources.map((s: { kbNo: string }) => s.kbNo)).toEqual([knowledge.kbNo]);
    } finally {
      config.DEV_AUTH_EMAIL = OPERATOR;
      await sql`DELETE FROM prototype_states WHERE user_email IN ${sql([approver, asker])}`;
    }
  });

  it('引き受けていない人・同意なしでは開始できない', async () => {
    await setupClaimedHandover(CASE_A);

    config.DEV_AUTH_EMAIL = STRANGER;
    const stranger = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      payload: { caseId: CASE_A, consent: { screenShare: true, remoteControl: true } },
    });
    expect(stranger.statusCode).toBe(403);
    expect(stranger.json().error.code).toBe('NOT_CLAIMED_OPERATOR');

    config.DEV_AUTH_EMAIL = OPERATOR;
    const noConsent = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      payload: { caseId: CASE_A, consent: { screenShare: true, remoteControl: false } },
    });
    expect(noConsent.statusCode).toBe(400);
    expect(noConsent.json().error.code).toBe('CONSENT_REQUIRED');

    const created = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      payload: { caseId: CASE_A, consent: { screenShare: true, remoteControl: true } },
    });
    expect(created.statusCode, created.body).toBe(200);
    const session = created.json().session;
    expect(session.device).toBe('MRK-NB-1000');
    expect(session.status).toBe('active');
    expect(session.capture.supported).toBe(false);
    expect(session.capture.reason).toContain('手動');
    expect(session.limits.maxSteps).toBe(20);

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      payload: { caseId: CASE_A, consent: { screenShare: true, remoteControl: true } },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('SESSION_ACTIVE');

    const listed = await app.inject({
      method: 'GET',
      url: `/api/terminal/sessions?caseId=${CASE_A}`,
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().session.id).toBe(session.id);
    expect(listed.json().steps).toEqual([]);
  });

  it('SM-04: 完了案件でも実行セッションを参照でき、新規開始は409で拒否される', async () => {
    await setupClaimedHandover(CASE_B);
    await sql`UPDATE case_handovers SET status = 'completed' WHERE case_id = ${CASE_B}`;

    // 参照（完了後も実行記録・文脈を読める）
    const read = await app.inject({
      method: 'GET',
      url: `/api/terminal/sessions?caseId=${CASE_B}`,
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().session).toBeNull();

    const context = await app.inject({
      method: 'GET',
      url: `/api/terminal/context?caseId=${CASE_B}`,
    });
    expect(context.statusCode, context.body).toBe(200);

    // 新規開始は従来どおり拒否（完了済みの引継ぎでは開始しない）
    const create = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      payload: { caseId: CASE_B, consent: { screenShare: false, remoteControl: true } },
    });
    expect(create.statusCode, create.body).toBe(409);
    expect(create.json().error.code).toBe('HANDOVER_NOT_ACTIVE');
  });

  it('提案→記録→終了→報告書→ナレッジ下書きまで通り、未対応の自動取込は拒否される', async () => {
    const handoverId = await setupClaimedHandover(CASE_B);
    const created = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      payload: { caseId: CASE_B, consent: { screenShare: true, remoteControl: true } },
    });
    expect(created.statusCode, created.body).toBe(200);
    const sessionId = created.json().session.id as string;

    const proposed = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/steps`,
      payload: { intent: 'スプーラの状態を確認したい' },
    });
    expect(proposed.statusCode, proposed.body).toBe(200);
    const step = proposed.json().step;
    expect(step.seq).toBe(1);
    expect(step.proposal.command).toContain('Get-Service Spooler');
    expect(step.proposal.risk).toBe('low');
    expect(step.proposal.warnings).toHaveLength(1);
    expect(step.executed).toBeNull();
    // AI には案件の文脈（件名・PC情報）が渡る。
    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}'));
    expect(sent.messages[0].role).toBe('system');
    expect(sent.messages[1].content).toContain('プリンタで印刷できない');
    expect(sent.messages[1].content).toContain('印刷スプーラ');

    const auto = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${step.id}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'Running',
        outputSource: 'auto',
        exitStatus: 'success',
      },
    });
    expect(auto.statusCode).toBe(400);
    expect(auto.json().error.code).toBe('CAPTURE_UNAVAILABLE');

    const recorded = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${step.id}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'Status Name\nStopped Spooler\n連絡先: user@example.com',
        outputSource: 'manual',
        exitStatus: 'failure',
        note: 'スプーラが停止していた',
      },
    });
    expect(recorded.statusCode, recorded.body).toBe(200);
    const executed = recorded.json().step.executed;
    expect(executed.exitStatus).toBe('failure');
    expect(executed.sha256).toMatch(/^[0-9a-f]{64}$/);
    // 保存前に伏せ字化する。
    expect(executed.output).not.toContain('user@example.com');

    const twice = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${step.id}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'again',
        outputSource: 'manual',
        exitStatus: 'success',
      },
    });
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error.code).toBe('STEP_RECORDED');

    const earlyReport = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/report`,
      payload: {},
    });
    expect(earlyReport.statusCode).toBe(409);
    expect(earlyReport.json().error.code).toBe('SESSION_ACTIVE');

    const closed = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/close`,
      payload: { reason: 'resolved', note: 'スプーラ再起動で復旧' },
    });
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().session.status).toBe('closed');
    expect(closed.json().session.closeReason).toBe('resolved');
    // 実行記録があるセッションの終了には警告を出さない（SM-07）。
    expect(closed.json().warnings).toEqual([]);

    const afterClose = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/steps`,
      payload: { intent: '追加確認' },
    });
    expect(afterClose.statusCode).toBe(409);
    expect(afterClose.json().error.code).toBe('SESSION_CLOSED');

    const report = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/report`,
      payload: {},
    });
    expect(report.statusCode, report.body).toBe(200);
    const reportBody = report.json().report;
    reportIds.push(reportBody.id);
    expect(reportBody.kind).toBe('helpdesk_resolved');
    expect(reportBody.files.html.url).toContain(`/api/reports/final/${reportBody.id}/html`);
    expect(reportBody.files.html.previewUrl).toContain('inline=1');

    const html = await app.inject({ method: 'GET', url: reportBody.files.html.url });
    expect(html.statusCode, html.body).toBe(200);
    expect(html.headers['content-disposition']).toContain('attachment');
    // ブラウザ内表示用は inline（新規タブで開いて読める）。
    const preview = await app.inject({ method: 'GET', url: reportBody.files.html.previewUrl });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.headers['content-disposition']).toContain('inline');

    // RSP 連携（サービスキー + 操作者メール）でも、作成者本人なら同じ報告書を取得できる。
    const integrationKey = 'k'.repeat(48);
    config.RSP_INTEGRATION_KEY = integrationKey;
    const viaRsp = await app.inject({
      method: 'GET',
      url: reportBody.files.html.previewUrl,
      headers: {
        'x-helpdesk-service-key': integrationKey,
        'x-operator-email': OPERATOR,
      },
    });
    expect(viaRsp.statusCode, viaRsp.body).toBe(200);
    expect(viaRsp.headers['content-disposition']).toContain('inline');
    const notOwner = await app.inject({
      method: 'GET',
      url: reportBody.files.html.previewUrl,
      headers: {
        'x-helpdesk-service-key': integrationKey,
        'x-operator-email': 'other-operator@example.com',
      },
    });
    expect(notOwner.statusCode).toBe(404);
    expect(html.body).toContain('RSP実行セッション');
    expect(html.body).toContain('Get-Service Spooler');
    expect(html.body).toContain('スプーラが停止していた');
    expect(html.body).not.toContain('user@example.com');

    const draft = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/knowledge-draft`,
      payload: {},
    });
    expect(draft.statusCode, draft.body).toBe(200);
    const knowledge = draft.json().knowledge;
    knowledgeIds.push(knowledge.id);
    expect(knowledge.kbNo).toMatch(/^KB-\d{4}-\d+$/);
    expect(knowledge.status).toBe('pending');

    const rows = await sql<{ status: string; kb_no: string; steps: string }[]>`
      SELECT status, kb_no, steps FROM knowledge WHERE id = ${knowledge.id}
    `;
    expect(rows[0]?.status).toBe('pending'); // 自動公開しない（承認待ち）
    expect(rows[0]?.steps).toContain('Get-Service Spooler');

    const again = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/knowledge-draft`,
      payload: {},
    });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().knowledge.id).toBe(knowledge.id); // 重複作成しない

    // 再読み込み相当: セッション DTO に kbNo が載る。
    const restored = await app.inject({
      method: 'GET',
      url: `/api/terminal/sessions/${sessionId}`,
    });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json().session.knowledge.kbNo).toBe(knowledge.kbNo);
    expect(restored.json().session.knowledge.status).toBe('pending');

    // 監査に一連の操作が残る。
    const audit = await sql<{ action: string }[]>`
      SELECT action FROM audit_log
      WHERE target_type = 'terminal_session' AND target_id = ${sessionId}
      ORDER BY id
    `;
    const actions = audit.map((row) => row.action);
    expect(actions).toContain('terminal.session.start');
    expect(actions).toContain('terminal.step.propose');
    expect(actions).toContain('terminal.step.record');
    expect(actions).toContain('terminal.session.close');
    expect(actions).toContain('terminal.report.build');
    expect(actions).toContain('terminal.knowledge.draft');

    // セッションと報告書が紐づく。
    const linked = await sql<{ report_id: string | null; knowledge_id: string | null }[]>`
      SELECT report_id, knowledge_id FROM terminal_sessions WHERE id = ${sessionId}
    `;
    expect(linked[0]?.report_id).toBe(reportBody.id);
    expect(linked[0]?.knowledge_id).toBe(knowledge.id);
    expect(handoverId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('RSPコマンドキュー: rsp_command の実出力と相関IDを保存し、報告書に載せる', async () => {
    await setupClaimedHandover(CASE_A);
    const created = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      payload: { caseId: CASE_A, consent: { screenShare: true, remoteControl: true } },
    });
    expect(created.statusCode, created.body).toBe(200);
    const sessionId = created.json().session.id as string;
    expect(created.json().session.rspSessionId).toBeNull();

    const proposed = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/steps`,
      payload: { intent: 'スプーラの状態をRSPのコマンドキューで確認する' },
    });
    expect(proposed.statusCode, proposed.body).toBe(200);
    const stepId = proposed.json().step.id as string;

    // rsp_command なのに rspCommandLogId が無い記録は 400（どの実行結果か追えないため）。
    const missingLogId = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${stepId}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'Running',
        outputSource: 'rsp_command',
        exitStatus: 'success',
      },
    });
    expect(missingLogId.statusCode).toBe(400);
    expect(missingLogId.json().error.code).toBe('VALIDATION_ERROR');

    const recorded = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${stepId}/record`,
      payload: {
        command: 'Get-Service Spooler | Select-Object Status,Name',
        output: 'Status Name\nRunning Spooler\n連絡先: user@example.com',
        outputSource: 'rsp_command',
        exitStatus: 'success',
        rspCommandLogId: 'cmdlog-20261026-0001',
        rspSessionId: 'rsess-42',
      },
    });
    expect(recorded.statusCode, recorded.body).toBe(200);
    const body = recorded.json();
    expect(body.step.executed.outputSource).toBe('rsp_command');
    expect(body.step.executed.rspCommandLogId).toBe('cmdlog-20261026-0001');
    expect(body.session.rspSessionId).toBe('rsess-42');
    // 保存前に伏せ字化し、ハッシュはマスク後の値で計算される（既存方針のまま）。
    expect(body.step.executed.output).not.toContain('user@example.com');
    expect(body.step.executed.sha256).toMatch(/^[0-9a-f]{64}$/);

    const savedStep = await sql<
      { rsp_command_log_id: string | null; output: string | null; output_source: string | null }[]
    >`
      SELECT rsp_command_log_id, output, output_source FROM terminal_steps WHERE id = ${stepId}
    `;
    expect(savedStep[0]?.rsp_command_log_id).toBe('cmdlog-20261026-0001');
    expect(savedStep[0]?.output_source).toBe('rsp_command');
    expect(savedStep[0]?.output).not.toContain('user@example.com');
    const savedSession = await sql<{ rsp_session_id: string | null }[]>`
      SELECT rsp_session_id FROM terminal_sessions WHERE id = ${sessionId}
    `;
    expect(savedSession[0]?.rsp_session_id).toBe('rsess-42');

    // 監査には相関IDだけを残す（コマンド・出力本文は入れない）。
    const audit = await sql<
      { detail: { rspCommandLogId?: string | null; rspSessionId?: string | null } | null }[]
    >`
      SELECT detail FROM audit_log
      WHERE action = 'terminal.step.record' AND target_id = ${sessionId}
      ORDER BY id DESC LIMIT 1
    `;
    expect(audit[0]?.detail?.rspCommandLogId).toBe('cmdlog-20261026-0001');
    expect(audit[0]?.detail?.rspSessionId).toBe('rsess-42');

    // 2 回目の record は既存挙動どおり 409。
    const twice = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${stepId}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'again',
        outputSource: 'rsp_command',
        exitStatus: 'success',
        rspCommandLogId: 'cmdlog-20261026-0001',
      },
    });
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error.code).toBe('STEP_RECORDED');

    // 相関済みのセッションは、別の rspSessionId で上書きしない（COALESCE）。
    const secondProposal = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/steps`,
      payload: { intent: '追加確認' },
    });
    expect(secondProposal.statusCode, secondProposal.body).toBe(200);
    const secondRecorded = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${secondProposal.json().step.id as string}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'Running',
        outputSource: 'rsp_command',
        exitStatus: 'success',
        rspCommandLogId: 'cmdlog-20261026-0002',
        rspSessionId: 'rsess-99',
      },
    });
    expect(secondRecorded.statusCode, secondRecorded.body).toBe(200);
    expect(secondRecorded.json().session.rspSessionId).toBe('rsess-42');

    const fetched = await app.inject({ method: 'GET', url: `/api/terminal/sessions/${sessionId}` });
    expect(fetched.statusCode, fetched.body).toBe(200);
    expect(fetched.json().session.rspSessionId).toBe('rsess-42');
    expect(fetched.json().steps[0].executed.rspCommandLogId).toBe('cmdlog-20261026-0001');

    const closed = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/close`,
      payload: { reason: 'resolved', note: 'RSPのコマンドキューで復旧を確認' },
    });
    expect(closed.statusCode, closed.body).toBe(200);

    const report = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/report`,
      payload: {},
    });
    expect(report.statusCode, report.body).toBe(200);
    const reportBody = report.json().report;
    reportIds.push(reportBody.id);

    const reportRows = await sql<
      {
        payload: {
          terminal?: {
            rspSessionId?: string;
            steps: Array<{ executed?: { rspCommandLogId?: string; outputSource?: string } }>;
          };
        };
      }[]
    >`
      SELECT payload FROM final_reports WHERE id = ${reportBody.id}
    `;
    const payload = reportRows[0]?.payload;
    expect(payload?.terminal?.rspSessionId).toBe('rsess-42');
    expect(payload?.terminal?.steps[0]?.executed?.outputSource).toBe('rsp_command');
    expect(payload?.terminal?.steps[0]?.executed?.rspCommandLogId).toBe('cmdlog-20261026-0001');

    const html = await app.inject({ method: 'GET', url: reportBody.files.html.previewUrl });
    expect(html.statusCode, html.body).toBe(200);
    expect(html.body).toContain('RSPコマンドキューから自動取込');
    expect(html.body).not.toContain('user@example.com');
  });

  it('RSP連携: 共有キーと操作者メールで案件文脈・PC情報・案件一覧を取得できる', async () => {
    await setupClaimedHandover(CASE_A);

    // 画面（Access）経由でも同じ context を取得できる。
    const uiContext = await app.inject({
      method: 'GET',
      url: `/api/terminal/context?caseId=${CASE_A}`,
    });
    expect(uiContext.statusCode, uiContext.body).toBe(200);
    const context = uiContext.json();
    expect(context.case.id).toBe(CASE_A);
    expect(context.requester.email).toBe(OPERATOR);
    expect(context.handover.device).toBe('MRK-NB-1000');
    expect(context.session).toBeNull();
    // PC情報は表示してよいが、IP・シリアルは伏せる。
    const values = context.pc.items.map((item: { k: string; v: string }) => `${item.k}=${item.v}`);
    expect(values).toContain('IPアドレス=[IPアドレス]');
    expect(values).toContain('シリアル番号=[シリアル番号]');
    expect(JSON.stringify(context)).not.toContain('10.1.2.3');
    expect(JSON.stringify(context)).not.toContain('SN123456');

    // 画面に出る INC 番号（ヘルプデスクのチケット）でも同じ案件を引ける。
    const byInc = await app.inject({
      method: 'GET',
      url: `/api/terminal/context?caseId=INC-${CASE_A}`,
    });
    expect(byInc.statusCode, byInc.body).toBe(200);
    expect(byInc.json().case.id).toBe(CASE_A);

    // 統合キー未設定なら 401（fail-closed）。
    const key = 'k'.repeat(48);
    const unset = await app.inject({
      method: 'GET',
      url: `/api/terminal/context?caseId=${CASE_A}`,
      headers: { 'x-helpdesk-service-key': key, 'x-operator-email': OPERATOR },
    });
    expect(unset.statusCode).toBe(401);

    config.RSP_INTEGRATION_KEY = key;
    const wrongKey = await app.inject({
      method: 'GET',
      url: `/api/terminal/context?caseId=${CASE_A}`,
      headers: { 'x-helpdesk-service-key': 'x'.repeat(48), 'x-operator-email': OPERATOR },
    });
    expect(wrongKey.statusCode).toBe(401);

    const missingOperator = await app.inject({
      method: 'GET',
      url: `/api/terminal/context?caseId=${CASE_A}`,
      headers: { 'x-helpdesk-service-key': key },
    });
    expect(missingOperator.statusCode).toBe(401);

    const integration = await app.inject({
      method: 'GET',
      url: `/api/terminal/context?caseId=${CASE_A}`,
      headers: { 'x-helpdesk-service-key': key, 'x-operator-email': OPERATOR },
    });
    expect(integration.statusCode, integration.body).toBe(200);
    expect(integration.json().case.subject).toContain('プリンタ');

    const cases = await app.inject({
      method: 'GET',
      url: '/api/terminal/cases?hostname=mrk-nb-1000',
      headers: { 'x-helpdesk-service-key': key, 'x-operator-email': OPERATOR },
    });
    expect(cases.statusCode, cases.body).toBe(200);
    const item = cases.json().items.find((entry: { caseId: string }) => entry.caseId === CASE_A);
    expect(item).toBeDefined();
    expect(item.session).toBeNull();

    const noMatch = await app.inject({
      method: 'GET',
      url: '/api/terminal/cases?hostname=NO-SUCH-DEVICE',
      headers: { 'x-helpdesk-service-key': key, 'x-operator-email': OPERATOR },
    });
    expect(noMatch.statusCode).toBe(200);
    expect(noMatch.json().items.some((entry: { caseId: string }) => entry.caseId === CASE_A)).toBe(
      false,
    );

    // 統合経路の操作は監査に via=rsp を残す（セッション作成で確認）。
    const created = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      headers: { 'x-helpdesk-service-key': key, 'x-operator-email': OPERATOR },
      payload: { caseId: CASE_A, consent: { screenShare: false, remoteControl: true } },
    });
    expect(created.statusCode, created.body).toBe(200);
    const audit = await sql<{ detail: unknown }[]>`
      SELECT detail FROM audit_log
      WHERE target_type = 'terminal_session' AND target_id = ${created.json().session.id}
        AND action = 'terminal.session.start'
      LIMIT 1
    `;
    expect((audit[0]?.detail as { via?: string })?.via).toBe('rsp');
  });

  it('本番相当: 統合リクエストはプロキシ秘密なしで通り、公開経路のなりすましは拒否される', async () => {
    await setupClaimedHandover(CASE_B);
    const key = 'k'.repeat(48);
    config.RSP_INTEGRATION_KEY = key;
    const originalRequireProxy = config.REQUIRE_PROXY_SECRET;
    const originalProxySecret = config.PROXY_SECRET;
    config.REQUIRE_PROXY_SECRET = true;
    config.PROXY_SECRET = 'p'.repeat(32);
    try {
      const integration = await app.inject({
        method: 'GET',
        url: `/api/terminal/context?caseId=${CASE_B}`,
        headers: { 'x-helpdesk-service-key': key, 'x-operator-email': OPERATOR },
      });
      expect(integration.statusCode, integration.body).toBe(200);

      const spoof = await app.inject({
        method: 'GET',
        url: `/api/terminal/context?caseId=${CASE_B}`,
        headers: {
          'x-helpdesk-service-key': key,
          'x-operator-email': OPERATOR,
          'x-proxy-secret': config.PROXY_SECRET,
        },
      });
      expect(spoof.statusCode).toBe(403);

      const noProxy = await app.inject({
        method: 'GET',
        url: `/api/terminal/context?caseId=${CASE_B}`,
      });
      expect(noProxy.statusCode).toBe(401);

      const viaProxy = await app.inject({
        method: 'GET',
        url: `/api/terminal/context?caseId=${CASE_B}`,
        headers: { 'x-proxy-secret': config.PROXY_SECRET },
      });
      expect(viaProxy.statusCode, viaProxy.body).toBe(200);
    } finally {
      config.REQUIRE_PROXY_SECRET = originalRequireProxy;
      config.PROXY_SECRET = originalProxySecret;
    }
  });

  it('SM-06: AIが情報不足で辞退した場合は502ではなく200＋理由を返す', async () => {
    await setupClaimedHandover(CASE_A);
    const created = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      payload: { caseId: CASE_A, consent: { screenShare: true, remoteControl: true } },
    });
    expect(created.statusCode, created.body).toBe(200);
    const sessionId = created.json().session.id as string;

    fetchMock.mockImplementationOnce(async () => {
      const content = JSON.stringify({
        command: '',
        purpose: '対象の端末とエラー内容が不足しているため、安全なコマンドを特定できません。',
        risk: 'medium',
        verify: '',
        rollback: '',
        warnings: [],
      });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const declined = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/steps`,
      payload: { intent: '状況を確認したい' },
    });
    expect(declined.statusCode, declined.body).toBe(200);
    const body = declined.json();
    expect(body.error).toBeUndefined();
    expect(body.declined).toBe(true);
    expect(body.step).toBeNull();
    expect(body.proposal).toBeNull();
    expect(String(body.reason)).toContain('安全なコマンドを特定できません');

    // 辞退はステップとして保存しない（ステップ上限・報告書の記録を汚さない）。
    const after = await app.inject({ method: 'GET', url: `/api/terminal/sessions/${sessionId}` });
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json().steps).toEqual([]);
  });

  it('SM-06: AI呼び出しの失敗・パース不能は従来どおり502 AI_UNAVAILABLE', async () => {
    await setupClaimedHandover(CASE_A);
    const created = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      payload: { caseId: CASE_A, consent: { screenShare: true, remoteControl: true } },
    });
    expect(created.statusCode, created.body).toBe(200);
    const sessionId = created.json().session.id as string;

    // API エラー
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ error: { message: 'upstream unavailable' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const failed = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/steps`,
      payload: { intent: '状況を確認したい' },
    });
    expect(failed.statusCode, failed.body).toBe(502);
    expect(failed.json().error.code).toBe('AI_UNAVAILABLE');

    // JSON として解釈できない応答
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: 'これはJSONではありません' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const unparsable = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/steps`,
      payload: { intent: '状況を確認したい' },
    });
    expect(unparsable.statusCode, unparsable.body).toBe(502);
    expect(unparsable.json().error.code).toBe('AI_UNAVAILABLE');
  });

  it('SM-07: 実行記録なしで終了すると warnings を返し、report の409は維持する', async () => {
    await setupClaimedHandover(CASE_B);
    const created = await app.inject({
      method: 'POST',
      url: '/api/terminal/sessions',
      payload: { caseId: CASE_B, consent: { screenShare: true, remoteControl: true } },
    });
    expect(created.statusCode, created.body).toBe(200);
    const sessionId = created.json().session.id as string;

    const closed = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/close`,
      payload: { reason: 'stopped' },
    });
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().session.status).toBe('closed');
    expect(closed.json().warnings).toHaveLength(1);
    expect(closed.json().warnings[0]).toContain('実行記録がありません');

    // 記録なしで close できる挙動は維持しつつ、report は従来どおり 409。
    const report = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/report`,
      payload: {},
    });
    expect(report.statusCode, report.body).toBe(409);
    expect(report.json().error.code).toBe('NO_RECORDED_STEPS');

    // 終了済みセッションへの close 再送でも同じ警告を返す（UI の再送に耐える）。
    const again = await app.inject({
      method: 'POST',
      url: `/api/terminal/sessions/${sessionId}/close`,
      payload: { reason: 'stopped' },
    });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().warnings).toHaveLength(1);
  });

  it('SM-09: RSP相関の端末が一致すれば記録し、監査にrsp情報を残す', async () => {
    const { sessionId, stepId, device } = await createSessionWithStep(CASE_A);
    config.RSP_SERVICE_KEY = 'k'.repeat(40);
    fetchMock.mockImplementationOnce(async (url: unknown, init: unknown) => {
      const urlText = String(url);
      expect(urlText).toContain('/api/v1/service/commands/cmdlog-sm09-1/correlation');
      const headers = (init as { headers?: Record<string, string> } | undefined)?.headers;
      expect(headers?.['X-RSP-Service-Key']).toBe(config.RSP_SERVICE_KEY);
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            log_id: 'cmdlog-sm09-1',
            device_id: 'device-abc',
            hostname: device,
            status: 'completed',
            channel: 'meshagent',
            operator_email: 'operator@example.com',
            created_at: '2026-10-27T00:00:00.000Z',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const recorded = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${stepId}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'Running',
        outputSource: 'rsp_command',
        exitStatus: 'success',
        rspCommandLogId: 'cmdlog-sm09-1',
      },
    });
    expect(recorded.statusCode, recorded.body).toBe(200);
    expect(recorded.json().step.executed.rspCommandLogId).toBe('cmdlog-sm09-1');
    expect(recorded.json().warnings).toEqual([]);

    const audit = await sql<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM audit_log
      WHERE action = 'terminal.step.record' AND target_id = ${sessionId}
      ORDER BY id DESC LIMIT 1
    `;
    expect(audit[0]?.detail.rspVerified).toBe(true);
    expect(audit[0]?.detail.rspDevice).toBe(device);
    expect(audit[0]?.detail.rspOperator).toBe('operator@example.com');
    expect(audit[0]?.detail.rspStatus).toBe('completed');
  });

  it('SM-09: RSP相関の扁平な応答（{success,data}ラップなし）でも端末一致を検証する', async () => {
    const { sessionId, stepId, device } = await createSessionWithStep(CASE_A);
    config.RSP_SERVICE_KEY = 'k'.repeat(40);
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            log_id: 'cmdlog-sm09-flat',
            device_id: 'device-abc',
            hostname: device,
            status: 'completed',
            channel: 'meshagent',
            operator_email: 'operator@example.com',
            created_at: '2026-10-27T00:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );

    const recorded = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${stepId}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'Running',
        outputSource: 'rsp_command',
        exitStatus: 'success',
        rspCommandLogId: 'cmdlog-sm09-flat',
      },
    });
    expect(recorded.statusCode, recorded.body).toBe(200);
    expect(recorded.json().warnings).toEqual([]);
    const audit = await sql<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM audit_log
      WHERE action = 'terminal.step.record' AND target_id = ${sessionId}
      ORDER BY id DESC LIMIT 1
    `;
    expect(audit[0]?.detail.rspVerified).toBe(true);
    expect(audit[0]?.detail.rspDevice).toBe(device);
  });

  it('SM-09: RSP相関の端末が一致しなければ409で記録しない', async () => {
    const { sessionId, stepId, device } = await createSessionWithStep(CASE_A);
    config.RSP_SERVICE_KEY = 'k'.repeat(40);
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              log_id: 'cmdlog-sm09-other',
              device_id: 'device-other',
              hostname: '202307036M',
              status: 'completed',
              channel: 'meshagent',
              operator_email: 'operator@example.com',
              created_at: '2026-10-27T00:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );

    const mismatched = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${stepId}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'Running',
        outputSource: 'rsp_command',
        exitStatus: 'success',
        rspCommandLogId: 'cmdlog-sm09-other',
      },
    });
    expect(mismatched.statusCode, mismatched.body).toBe(409);
    expect(mismatched.json().error.code).toBe('RSP_DEVICE_MISMATCH');
    const message = String(mismatched.json().error.message);
    expect(message).toContain('202307036M');
    expect(message).toContain(device);

    // 記録されていない（ステップは未実行のまま・監査にも記録行なし）。
    const sessions = await app.inject({
      method: 'GET',
      url: `/api/terminal/sessions/${sessionId}`,
    });
    expect(sessions.statusCode, sessions.body).toBe(200);
    expect(sessions.json().steps[0].executed).toBeNull();
    const audit = await sql<{ id: string }[]>`
      SELECT id FROM audit_log
      WHERE action = 'terminal.step.record' AND target_id = ${sessionId}
    `;
    expect(audit).toHaveLength(0);
  });

  it('SM-09: RSP未設定なら従来どおり記録し、監査はrspVerified:false', async () => {
    const { sessionId, stepId } = await createSessionWithStep(CASE_B);
    config.RSP_SERVICE_KEY = undefined;

    const recorded = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${stepId}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'Running',
        outputSource: 'rsp_command',
        exitStatus: 'success',
        rspCommandLogId: 'cmdlog-sm09-unset',
      },
    });
    expect(recorded.statusCode, recorded.body).toBe(200);
    expect(recorded.json().warnings).toEqual([]);
    // AI提案の1回だけ。RSPへの相関問い合わせは行わない。
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const audit = await sql<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM audit_log
      WHERE action = 'terminal.step.record' AND target_id = ${sessionId}
      ORDER BY id DESC LIMIT 1
    `;
    expect(audit[0]?.detail.rspVerified).toBe(false);
    expect(audit[0]?.detail.rspDevice).toBeUndefined();
  });

  it('SM-09: RSP呼び出しが5xxなら記録は許可し、warningsを返す', async () => {
    const { sessionId, stepId } = await createSessionWithStep(CASE_A);
    config.RSP_SERVICE_KEY = 'k'.repeat(40);
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ success: false, message: 'upstream error' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const recorded = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${stepId}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'Running',
        outputSource: 'rsp_command',
        exitStatus: 'success',
        rspCommandLogId: 'cmdlog-sm09-503',
      },
    });
    expect(recorded.statusCode, recorded.body).toBe(200);
    expect(recorded.json().warnings).toHaveLength(1);
    expect(String(recorded.json().warnings[0])).toContain('RSPの相関確認');

    const audit = await sql<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM audit_log
      WHERE action = 'terminal.step.record' AND target_id = ${sessionId}
      ORDER BY id DESC LIMIT 1
    `;
    expect(audit[0]?.detail.rspVerified).toBe(false);
  });

  it('SM-09: RSP相関が404なら記録せず409 RSP_COMMAND_NOT_FOUND', async () => {
    const { stepId } = await createSessionWithStep(CASE_B);
    config.RSP_SERVICE_KEY = 'k'.repeat(40);
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ success: false, error_code: 'COMMAND_NOT_FOUND' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const missing = await app.inject({
      method: 'POST',
      url: `/api/terminal/steps/${stepId}/record`,
      payload: {
        command: 'Get-Service Spooler',
        output: 'Running',
        outputSource: 'rsp_command',
        exitStatus: 'success',
        rspCommandLogId: 'cmdlog-sm09-missing',
      },
    });
    expect(missing.statusCode, missing.body).toBe(409);
    expect(missing.json().error.code).toBe('RSP_COMMAND_NOT_FOUND');
  });
});
