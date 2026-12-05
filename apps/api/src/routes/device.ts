import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateUi } from '../auth/ui.js';
import { config } from '../config.js';
import { sql } from '../db.js';
import {
  agentInputToInventory,
  browserInputToInventory,
  buildPrototypeDeviceSnapshot,
} from '../domain/device.js';
import { ApiError, badRequest, unauthorized } from '../errors.js';
import { appendAudit } from '../lib/audit-log.js';
import {
  inventorySummary,
  loadClientInventory,
  resolveBrowserDeviceId,
  storeDeviceInventory,
} from '../lib/device-inventory.js';
import { jsonbValue } from '../lib/jsonb-value.js';
import { checkRateLimit, clientAddress } from '../lib/rate-limit.js';
import { executionSourceOf, resultSourceAccepted } from '../resolve/execution-source.js';

const Int = (min: number, max: number) => z.number().int().min(min).max(max);
const Num = (min: number, max: number) => z.number().min(min).max(max);

const ScreenSchema = z.object({
  width: Int(1, 20000).optional(),
  height: Int(1, 20000).optional(),
  pixelRatio: Num(0.1, 20).optional(),
  colorDepth: Int(1, 64).optional(),
});

const GpuSchema = z.object({
  name: z.string().max(300).optional(),
  vendor: z.string().max(200).optional(),
  driver: z.string().max(200).optional(),
});

const AdapterSchema = z.object({
  name: z.string().max(200),
  type: z.string().max(100).optional(),
  status: z.string().max(100).optional(),
  vpn: z.boolean().optional(),
});

const NetworkSchema = z.object({
  adapters: z.array(AdapterSchema).max(80).optional(),
  ipv4: z.array(z.string().max(60)).max(30).optional(),
  online: z.boolean().optional(),
  effectiveType: z.string().max(30).optional(),
  downlinkMbps: Num(0, 100000).optional(),
  rttMs: Num(0, 60000).optional(),
});

const MediaDevicesSchema = z.object({
  audioOutput: Int(0, 100).optional(),
  audioInput: Int(0, 100).optional(),
  videoInput: Int(0, 100).optional(),
});

const PrinterSchema = z.object({
  name: z.string().max(200),
  status: z.string().max(100).optional(),
  jobs: Int(0, 10000).optional(),
});

const BrowserInfoSchema = z.object({
  name: z.string().max(100).optional(),
  version: z.string().max(100).optional(),
  userAgent: z.string().max(1000).optional(),
  languages: z.array(z.string().max(30)).max(20).optional(),
  timezone: z.string().max(100).optional(),
  pdfViewer: z.boolean().optional(),
  cookiesEnabled: z.boolean().optional(),
  maxTouchPoints: Int(0, 100).optional(),
});

const HardwareSchema = z.object({
  assetNo: z.string().max(100).optional(),
  serial: z.string().max(200).optional(),
  model: z.string().max(200).optional(),
  manufacturer: z.string().max(200).optional(),
  domainJoined: z.string().max(200).optional(),
  cpu: z
    .object({
      model: z.string().max(300).optional(),
      cores: Int(1, 4096).optional(),
      logicalCores: Int(1, 4096).optional(),
      speedMHz: Num(0, 100000).optional(),
      usagePercent: Num(0, 100).optional(),
    })
    .optional(),
  memory: z
    .object({
      totalBytes: Num(0, 10 ** 15).optional(),
      freeBytes: Num(0, 10 ** 15).optional(),
      usagePercent: Num(0, 100).optional(),
    })
    .optional(),
  disks: z
    .array(
      z.object({
        name: z.string().max(100).optional(),
        mount: z.string().max(100).optional(),
        totalBytes: Num(0, 10 ** 15).optional(),
        freeBytes: Num(0, 10 ** 15).optional(),
        encrypted: z.boolean().optional(),
      }),
    )
    .max(50)
    .optional(),
  gpu: z.array(GpuSchema).max(20).optional(),
  network: NetworkSchema.optional(),
  battery: z
    .object({ levelPercent: Num(0, 100).optional(), charging: z.boolean().optional() })
    .optional(),
  screen: ScreenSchema.optional(),
  storage: z
    .object({
      quotaBytes: Num(0, 10 ** 15).optional(),
      usageBytes: Num(0, 10 ** 15).optional(),
    })
    .optional(),
  mediaDevices: MediaDevicesSchema.optional(),
  printers: z.array(PrinterSchema).max(100).optional(),
  printSpooler: z.string().max(100).optional(),
  audioOutput: z.string().max(200).optional(),
  usbDevices: Int(0, 1000).optional(),
  uptimeSeconds: Num(0, 10 ** 10).optional(),
  tempBytes: Num(0, 10 ** 15).optional(),
  sharedFolder: z
    .object({
      path: z.string().max(500).optional(),
      accessible: z.boolean().optional(),
    })
    .optional(),
});

const SoftwareAppSchema = z.object({
  name: z.string().trim().min(1).max(300),
  version: z.string().max(100).optional(),
  publisher: z.string().max(200).optional(),
});

const SecuritySchema = z.object({
  antivirus: z
    .object({
      enabled: z.boolean().optional(),
      name: z.string().max(200).optional(),
      signature: z.string().max(200).optional(),
    })
    .optional(),
  diskEncryption: z
    .object({ enabled: z.boolean().optional(), detail: z.string().max(300).optional() })
    .optional(),
  windowsUpdate: z
    .object({
      pending: Int(0, 10000).optional(),
      lastInstalled: z.string().max(100).optional(),
      detail: z.string().max(300).optional(),
    })
    .optional(),
  firewall: z
    .object({ enabled: z.boolean().optional(), detail: z.string().max(300).optional() })
    .optional(),
  recentErrors: Int(0, 1000000).optional(),
});

const BrowserInputSchema = z.object({
  deviceId: z.string().trim().min(1).max(120),
  platform: z.string().max(100).optional(),
  os: z.string().max(200).optional(),
  arch: z.string().max(60).optional(),
  browser: BrowserInfoSchema.optional(),
  hardware: z
    .object({
      cpuCores: Int(1, 4096).optional(),
      deviceMemoryGB: Num(0, 4096).optional(),
      screen: ScreenSchema.optional(),
      gpu: GpuSchema.optional(),
      storage: z
        .object({
          quotaBytes: Num(0, 10 ** 15).optional(),
          usageBytes: Num(0, 10 ** 15).optional(),
        })
        .optional(),
      battery: z
        .object({ level: Num(0, 1).optional(), charging: z.boolean().optional() })
        .optional(),
      network: NetworkSchema.optional(),
      mediaDevices: MediaDevicesSchema.optional(),
    })
    .optional(),
  software: z
    .object({ pdfViewer: z.boolean().optional(), cookiesEnabled: z.boolean().optional() })
    .optional(),
  collectedAt: z.string().datetime().optional(),
});

const AgentInputSchema = z.object({
  deviceId: z.string().trim().min(1).max(200),
  hostname: z.string().max(200).optional(),
  os: z.string().max(300).optional(),
  platform: z.string().max(100).optional(),
  arch: z.string().max(60).optional(),
  hardware: HardwareSchema.optional(),
  software: z.array(SoftwareAppSchema).max(300).optional(),
  security: SecuritySchema.optional(),
  // UI に表示された WEB-XXXXXXXX（ブラウザ端末）とエージェントをリンクする。
  browserDeviceId: z.string().trim().max(120).optional(),
  collectedAt: z.string().datetime().optional(),
});

const DiscardQuerySchema = z.object({
  deviceId: z.string().trim().min(1).max(120),
});

const DeviceQuerySchema = z.object({
  deviceId: z.string().trim().max(120).optional(),
});

function deviceTokenFrom(request: FastifyRequest): string | null {
  const raw = request.headers['x-device-token'];
  const token = Array.isArray(raw) ? raw[0] : raw;
  if (!token || typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (trimmed.length < 20 || trimmed.length > 200) return null;
  return trimmed;
}

/**
 * 端末エージェントの権限区分（Migration 016）。
 * - standard: 昇格不要のコマンドだけを配信する（既存トークンの既定）。
 * - admin   : 昇格必須（skills.requires->>'elevation' = 'true'）のコマンドだけを配信する。
 *
 * 分離はサーバ側で強制する（エージェント側の制限は二重防御であり、単独で信頼しない）。
 */
type DevicePrivilege = 'standard' | 'admin';

interface DeviceIdentity {
  email: string;
  deviceId: string | null;
  privilege: DevicePrivilege;
}

/**
 * 端末エージェントのトークンを検証する。
 * `requireDevice` のときは `x-device-id` を必須にし、トークンへ端末をバインドする（TOFU）。
 * 以後は同じトークンで別の端末IDを名乗れない（端末バインド）。
 * `privilege` はトークンに保存された権限区分を返す（想定外の値は standard に倒す）。
 */
async function authenticateDeviceToken(
  request: FastifyRequest,
  options: { requireDevice?: boolean } = {},
): Promise<DeviceIdentity> {
  const token = deviceTokenFrom(request);
  if (!token) throw unauthorized('端末エージェントのデバイストークンが必要です。');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const rows = await sql<{ user_email: string; device_id: string | null; privilege: string }[]>`
    SELECT user_email, device_id, privilege
    FROM device_tokens
    WHERE token_hash = ${tokenHash} AND revoked_at IS NULL
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) throw unauthorized('デバイストークンが無効です。');
  // CHECK 制約で 2 値に限定済みだが、防御的に未知の値は standard へ倒す（fail-closed）。
  const privilege: DevicePrivilege = row.privilege === 'admin' ? 'admin' : 'standard';
  const rawHeader = request.headers['x-device-id'];
  const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const claimed = typeof header === 'string' ? header.trim().slice(0, 120) : '';
  if (options.requireDevice && !claimed) {
    throw new ApiError(400, 'DEVICE_ID_REQUIRED', '端末ID（x-device-id）が必要です。');
  }
  let deviceId = row.device_id;
  if (claimed) {
    if (!deviceId) {
      await sql`
        UPDATE device_tokens SET device_id = ${claimed}, last_used_at = now()
        WHERE token_hash = ${tokenHash} AND device_id IS NULL
      `;
      deviceId = claimed;
    } else if (deviceId !== claimed) {
      throw new ApiError(
        403,
        'DEVICE_MISMATCH',
        'このデバイストークンは別の端末に紐づいています。',
      );
    }
  }
  await sql`UPDATE device_tokens SET last_used_at = now() WHERE token_hash = ${tokenHash}`;
  return { email: row.user_email, deviceId, privilege };
}

async function snapshotResponse(email: string, browserDeviceId?: string) {
  const merged = await loadClientInventory(email, browserDeviceId);
  if (!merged) return { inventory: null, snapshot: null };
  return {
    inventory: inventorySummary(merged),
    snapshot: buildPrototypeDeviceSnapshot(merged),
  };
}

function asJsonValue<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }
  return value as T;
}

export async function deviceRoutes(app: FastifyInstance): Promise<void> {
  // ブラウザから取得できる実端末情報（読み取りのみ）。
  app.post(
    '/device/browser',
    { preHandler: authenticateUi, bodyLimit: 256 * 1024 },
    async (request) => {
      if (!request.uiEmail) throw badRequest('UI の認証情報がありません。');
      const input = BrowserInputSchema.parse(request.body);
      const inventory = browserInputToInventory(input);
      await storeDeviceInventory(request.uiEmail, inventory);
      return { ok: true, ...(await snapshotResponse(request.uiEmail, inventory.deviceId)) };
    },
  );

  // 同意の取り消し: 本人の指定ブラウザで取得した 1 行だけを削除する。エージェントの行、
  // 他の端末、受付済みチケットの pc_info は消さない。0 件でも 200（再実行できる）。
  app.delete('/device/browser', { preHandler: authenticateUi }, async (request) => {
    const email = request.uiEmail;
    if (!email) throw badRequest('UI の認証情報がありません。');
    const { deviceId } = DiscardQuerySchema.parse(request.query);
    if (!checkRateLimit(`device-discard:${email}`, 30, 60_000)) {
      throw new ApiError(429, 'RATE_LIMITED', '操作が多すぎます。少し待ってください。');
    }
    const deleted = await sql.begin(async (tx) => {
      const rows = await tx`
        DELETE FROM device_inventories
        WHERE user_email = ${email} AND source = 'browser' AND device_id = ${deviceId}
        RETURNING device_id
      `;
      if (rows.length > 0) {
        await appendAudit(tx, {
          actorId: null,
          action: 'device.browser.discard',
          targetType: 'device_inventory',
          targetId: deviceId,
          detail: { email, deviceId, deleted: rows.length },
        });
      }
      return rows.length;
    });
    return { ok: true, deleted };
  });

  // ログイン中ユーザーの最新 PC 情報（ブラウザ + エージェントをマージ）。
  app.get('/device/inventory', { preHandler: authenticateUi }, async (request) => {
    if (!request.uiEmail) throw badRequest('UI の認証情報がありません。');
    const query = DeviceQuerySchema.parse(request.query);
    return { ok: true, ...(await snapshotResponse(request.uiEmail, query.deviceId)) };
  });

  // 端末エージェントからの取り込み。Access のパス限定アプリ（/api/device/agent）は
  // ブラウザセッションを持たないため、アプリ側のデバイストークンでユーザーに紐づける。
  // ── 実端末コマンド（許可リストのみ） ─────────────────────────────
  // UI が提案の Y 承認後に登録し、端末エージェントが取りに来て実行する。
  // 端末エージェントの経路は Access のサービスドメイン + デバイストークンで守る。
  const CommandResultSchema = z.object({
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().max(2000).optional(),
  });
  const CommandIdSchema = z.object({ id: z.string().uuid() });

  // 画面から端末コマンドを作る経路は閉じた（ユーザーの判断。docs/67）。Skill、本人の Y、承認のハッシュ、
  // 期限のどれも通らずに端末へ届くため。端末の操作は解決ループの承認を通す。
  app.post('/device/command', { preHandler: authenticateUi }, async () => {
    throw new ApiError(
      410,
      'DEVICE_COMMAND_CLOSED',
      'この経路は閉じました。端末の操作は本人の承認を通す経路で行います。',
    );
  });

  // 端末エージェントが次のコマンドを取得する（1件だけ・配信済みに更新）。
  //
  // 権限分離（Migration 016 / docs/25 §12・§17-2）:
  //   昇格必須かどうかは device_commands.skill_id + skill_version から
  //   skills.requires->>'elevation' を EXISTS で参照して判定する。
  //     - skill_id IS NULL（既存 SPOOLER_RESTART 等）は昇格不要として standard に配信する。
  //     - requires->>'elevation' は bool の true も文字列 "true" も 'true' になる。
  //       値が無い/NULL の場合は EXISTS が false になり standard 扱い（fail-closed）。
  //   `EXISTS(...) = (privilege = 'admin')` により、
  //     standard → 昇格不要求のコマンドだけ / admin → 昇格必須のコマンドだけ を満たす。
  app.get('/device/command', async (request, reply) => {
    const { email, deviceId, privilege } = await authenticateDeviceToken(request, {
      requireDevice: true,
    });
    // 経路②が on でなければ配送しない（docs/67）。結果の受付は下で動かし続ける。
    if (config.RESOLVE_PATH_MODE !== 'on') return reply.code(204).send();
    const rows = await sql<{ id: string }[]>`
      UPDATE device_commands
      SET status = 'delivered', delivered_at = now(),
          device_id = COALESCE(device_id, ${deviceId})
      WHERE id = (
        SELECT dc.id FROM device_commands dc
        WHERE dc.user_email = ${email} AND dc.status = 'queued'
          -- 緊急停止中はどの経路で積まれた指示も配らない。
          AND NOT EXISTS (SELECT 1 FROM ops_estop WHERE id = 1 AND active)
          AND (dc.device_id IS NULL OR dc.device_id = ${deviceId})
          AND (
            EXISTS (
              SELECT 1 FROM skills sk
              WHERE sk.id = dc.skill_id
                AND sk.version = dc.skill_version
                AND sk.requires->>'elevation' = 'true'
            ) = (${privilege}::text = 'admin')
          )
          AND (
            dc.session_id IS NULL OR EXISTS (
              SELECT 1 FROM resolution_sessions s
              WHERE s.id = dc.session_id
                AND s.status IN ('waiting_execute', 'executing', 'waiting_continue')
                -- 期限切れの解決ステップは配信しない（配信と期限判定を同一 UPDATE で原子的に行う）。
                AND (
                  dc.step_id IS NULL OR EXISTS (
                    SELECT 1 FROM resolution_steps st
                    WHERE st.id = dc.step_id
                      AND st.status IN ('approved', 'executing')
                      AND (st.deadline_at IS NULL OR st.deadline_at > now())
                  )
                )
            )
          )
        ORDER BY dc.created_at
        LIMIT 1
      )
      AND status = 'queued'
      RETURNING id, op_id, params, created_at, skill_id, skill_version,
                skill_content_hash, session_id, step_id, device_id
    `;
    if (!rows[0]) return reply.code(204).send();
    const command = rows[0] as { params?: unknown };
    return { ok: true, command: { ...command, params: asJsonValue(command.params) ?? {} } };
  });

  // 端末エージェントの実行結果。
  // 配信時と同じ判定で「そのコマンドの要求権限」を求め、トークンの privilege と
  // 一致しなければ 403 にする（配信時の取り違え・別エージェントによる横取りを防ぐ）。
  app.post('/device/command/:id/result', async (request) => {
    const { email, deviceId, privilege } = await authenticateDeviceToken(request, {
      requireDevice: true,
    });
    const { id } = CommandIdSchema.parse(request.params);
    const input = CommandResultSchema.parse(request.body);
    const existing = await sql<
      { device_id: string | null; skill_id: string | null; requires_elevation: boolean }[]
    >`
      SELECT dc.device_id, dc.skill_id,
        EXISTS (
          SELECT 1 FROM skills sk
          WHERE sk.id = dc.skill_id
            AND sk.version = dc.skill_version
            AND sk.requires->>'elevation' = 'true'
        ) AS requires_elevation
      FROM device_commands dc
      WHERE dc.id = ${id} AND dc.user_email = ${email}
      LIMIT 1
    `;
    if (!existing[0]) throw new ApiError(404, 'NOT_FOUND', '対象のコマンドが見つかりません。');
    if (existing[0].device_id && existing[0].device_id !== deviceId) {
      throw new ApiError(403, 'DEVICE_MISMATCH', 'コマンドの対象端末と一致しません。');
    }
    const required: DevicePrivilege = existing[0].requires_elevation ? 'admin' : 'standard';
    if (required !== privilege) {
      throw new ApiError(
        403,
        'PRIVILEGE_MISMATCH',
        'このコマンドの要求権限とエージェントの権限が一致しません。',
      );
    }
    // 模擬・出所不明の Skill 結果は本番へ入れない。保存せず失敗として閉じ、案件は担当者へ回す。
    // skill_id の無い既存経路（SPOOLER_RESTART）と、結果を持たない失敗報告は対象外。
    const source = executionSourceOf(input.result);
    if (
      existing[0].skill_id &&
      input.ok &&
      !resultSourceAccepted(source, { nodeEnv: config.NODE_ENV, authMode: config.AUTH_MODE })
    ) {
      const message =
        source === 'mock'
          ? '模擬の結果は本番では受け付けません（実端末で実行されていません）。'
          : '実行元を確認できない結果は本番では受け付けません。端末エージェントを更新してください。';
      await sql`
        UPDATE device_commands
        SET status = 'failed', result = NULL, error = ${message}, completed_at = now()
        WHERE id = ${id} AND user_email = ${email} AND status = 'delivered'
      `;
      throw new ApiError(
        403,
        source === 'mock' ? 'MOCK_RESULT_FORBIDDEN' : 'UNVERIFIED_RESULT_SOURCE',
        message,
      );
    }
    const rows = await sql<{ id: string }[]>`
      UPDATE device_commands
      SET status = ${input.ok ? 'done' : 'failed'},
          result = ${jsonbValue(input.result ?? null)},
          error = ${input.error ?? null},
          completed_at = now()
      WHERE id = ${id} AND user_email = ${email} AND status = 'delivered'
      RETURNING id, status, result, error, completed_at
    `;
    if (!rows[0]) {
      // 結果の再送（docs/66 §10）。同じ内容は受領済みとして返し、違う内容は上書きしない。
      const [same] = await sql<{ status: string; same: boolean }[]>`
        SELECT status,
               status = ${input.ok ? 'done' : 'failed'}
                 AND result IS NOT DISTINCT FROM ${jsonbValue(input.result ?? null)}
                 AND error IS NOT DISTINCT FROM ${input.error ?? null} AS same
        FROM device_commands
        WHERE id = ${id} AND user_email = ${email} AND status IN ('done', 'failed')
      `;
      if (same?.same) return { ok: true, duplicate: true };
      if (same) {
        throw new ApiError(409, 'RESULT_CONFLICT', 'このコマンドには別の結果を受領済みです。');
      }
      throw new ApiError(404, 'NOT_FOUND', '対象のコマンドが見つかりません。');
    }
    const command = rows[0] as { result?: unknown };
    return { ok: true, command: { ...command, result: asJsonValue(command.result) } };
  });

  // UI からの状態確認。
  app.get('/device/command/:id', { preHandler: authenticateUi }, async (request) => {
    if (!request.uiEmail) throw badRequest('UI の認証情報がありません。');
    const { id } = CommandIdSchema.parse(request.params);
    const rows = await sql<{ id: string }[]>`
      SELECT id, op_id, status, device_id, result, error, created_at, delivered_at, completed_at
      FROM device_commands
      WHERE id = ${id} AND user_email = ${request.uiEmail}
    `;
    if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', '対象のコマンドが見つかりません。');
    const command = rows[0] as { result?: unknown };
    return { ok: true, command: { ...command, result: asJsonValue(command.result) } };
  });

  app.post('/device/agent', { bodyLimit: 2 * 1024 * 1024 }, async (request) => {
    if (!checkRateLimit(`device-agent:${clientAddress(request)}`, 30, 60_000)) {
      throw new ApiError(429, 'RATE_LIMITED', '端末エージェントのリクエストが多すぎます。');
    }
    const { email } = await authenticateDeviceToken(request);
    const input = AgentInputSchema.parse(request.body);
    const inventory = agentInputToInventory(input);
    const linkedDeviceId = input.browserDeviceId
      ? await resolveBrowserDeviceId(email, input.browserDeviceId)
      : null;
    if (linkedDeviceId) inventory.deviceId = linkedDeviceId;
    await storeDeviceInventory(email, inventory);
    request.uiEmail = email;
    if (!linkedDeviceId) {
      return {
        ok: true,
        linked: false,
        inventory: inventorySummary(inventory),
        snapshot: buildPrototypeDeviceSnapshot(inventory),
      };
    }
    return { ok: true, linked: true, ...(await snapshotResponse(email, linkedDeviceId)) };
  });
}
