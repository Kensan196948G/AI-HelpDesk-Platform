import { sql } from '../db.js';
import { ApiError } from '../errors.js';

/**
 * 運用統合 UI の緊急停止（`ops_estop` の 1 行）。
 * 新しい接続と端末への指示の配信を、画面ではなくサーバで止める（docs/104 §12）。
 * 結果の受付、停止・終了・本人の N、参照には使わない。
 */
export async function isOpsEstopActive(): Promise<boolean> {
  const rows = await sql<{ active: boolean }[]>`SELECT active FROM ops_estop WHERE id = 1`;
  return Boolean(rows[0]?.active);
}

export const ESTOP_MESSAGE = '緊急停止中です。解除してからやり直してください。';

export async function assertNotOpsEstopped(): Promise<void> {
  if (await isOpsEstopActive()) throw new ApiError(409, 'ESTOP_ACTIVE', ESTOP_MESSAGE);
}
