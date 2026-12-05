import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../config.js';
import { sql } from '../db.js';
import { jsonbValue } from '../lib/jsonb-value.js';
import { resetRateLimits } from '../lib/rate-limit.js';
import { buildServer } from '../server.js';

/** 同意の取り消し: 本人のこのブラウザの端末情報 1 行だけを削除する。 */
const EMAIL = 'discard-me@example.com';
const OTHER = 'discard-other@example.com';
const DEVICE = 'discard-browser-1';
const SECOND = 'discard-browser-2';

let app: FastifyInstance;
const originalEmail = config.DEV_AUTH_EMAIL;

async function seed(email: string, source: 'browser' | 'agent', deviceId: string) {
  await sql`
    INSERT INTO device_inventories (user_email, source, device_id, data)
    VALUES (${email}, ${source}, ${deviceId}, ${jsonbValue({ deviceId, software: [] })})
    ON CONFLICT (user_email, source, device_id) DO NOTHING
  `;
}

async function rows() {
  const found = await sql<{ user_email: string; source: string; device_id: string }[]>`
    SELECT user_email, source, device_id FROM device_inventories
    WHERE user_email IN (${EMAIL}, ${OTHER})
  `;
  return found.map((r) => `${r.user_email}/${r.source}/${r.device_id}`).sort();
}

const discard = (deviceId: string) =>
  app.inject({
    method: 'DELETE',
    url: `/api/device/browser?deviceId=${encodeURIComponent(deviceId)}`,
  });

const auditCount = async () =>
  (
    await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM audit_log
      WHERE action = 'device.browser.discard' AND detail->>'email' = ${EMAIL}
    `
  )[0]?.n ?? 0;

beforeAll(async () => {
  config.DEV_AUTH_EMAIL = EMAIL;
  app = await buildServer({ logger: false });
  await app.ready();
});

beforeEach(async () => {
  resetRateLimits();
  await sql`DELETE FROM device_inventories WHERE user_email IN (${EMAIL}, ${OTHER})`;
  await seed(EMAIL, 'browser', DEVICE);
  await seed(EMAIL, 'browser', SECOND);
  await seed(EMAIL, 'agent', DEVICE);
  await seed(OTHER, 'browser', DEVICE);
});

afterAll(async () => {
  await sql`DELETE FROM device_inventories WHERE user_email IN (${EMAIL}, ${OTHER})`;
  config.DEV_AUTH_EMAIL = originalEmail;
  await app.close();
});

describe('DELETE /api/device/browser', () => {
  it('本人の指定ブラウザの行だけを削除し、監査に 1 行残す', async () => {
    const before = await auditCount();
    const response = await discard(DEVICE);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ ok: true, deleted: 1 });
    expect(await rows()).toEqual(
      [
        `${EMAIL}/agent/${DEVICE}`,
        `${EMAIL}/browser/${SECOND}`,
        `${OTHER}/browser/${DEVICE}`,
      ].sort(),
    );
    expect(await auditCount()).toBe(before + 1);
  });

  it('繰り返しても 200（0 件）で、監査は増えない', async () => {
    await discard(DEVICE);
    const before = await auditCount();
    const again = await discard(DEVICE);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toEqual({ ok: true, deleted: 0 });
    expect(await auditCount()).toBe(before);
  });

  it('deviceId が無い・長すぎる指定は 400 で何も消さない', async () => {
    const before = await rows();
    const none = await app.inject({ method: 'DELETE', url: '/api/device/browser' });
    expect(none.statusCode).toBe(400);
    expect((await discard('x'.repeat(121))).statusCode).toBe(400);
    expect(await rows()).toEqual(before);
  });

  it('認証が無ければ 401', async () => {
    const mode = config.AUTH_MODE;
    config.AUTH_MODE = 'cloudflare-access';
    try {
      expect((await discard(DEVICE)).statusCode).toBe(401);
      expect(await rows()).toHaveLength(4);
    } finally {
      config.AUTH_MODE = mode;
    }
  });
});
