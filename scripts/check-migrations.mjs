#!/usr/bin/env node
/**
 * この release の migration がすべて DB に適用済みかを読み取り専用で確認する（docs/104 §4）。
 * 未適用のまま切り替えると health は通るのに、新しい表を使う API だけが失敗する。
 *
 * 使い方: DATABASE_URL を環境で渡して node scripts/check-migrations.mjs [migrations dir]
 * 終了値: 0=すべて適用済み、1=未適用あり、2=確認できない。接続情報は表示しない。
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';
import { isMainModule } from './lib/is-main.mjs';

/** DB が release より新しい（rollback）場合は問題にしない。 */
export function pendingMigrations(files, applied) {
  const done = new Set(applied);
  return files.filter((file) => file.endsWith('.sql') && !done.has(file)).sort();
}

async function main(argv) {
  const dir = argv[0] ?? path.resolve(import.meta.dirname, '..', 'db', 'migrations');
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('[check-migrations] DATABASE_URL がありません。');
    return 2;
  }
  let sql;
  try {
    const files = await readdir(dir);
    sql = postgres(url, { max: 1, connect_timeout: 10, onnotice: () => {} });
    const applied = await sql.begin('read only', async (tx) => {
      const [table] = await tx`SELECT to_regclass('schema_migrations')::text AS name`;
      if (!table?.name) return [];
      const rows = await tx`SELECT version FROM schema_migrations`;
      return rows.map((row) => row.version);
    });
    const pending = pendingMigrations(files, applied);
    if (pending.length === 0) {
      console.log('[check-migrations] すべて適用済みです。');
      return 0;
    }
    console.error(`[check-migrations] 未適用の migration: ${pending.join(', ')}`);
    return 1;
  } catch (error) {
    // 例外の本文は接続情報を含み得るため、コードだけを出す。
    console.error(`[check-migrations] 確認できません（${error?.code ?? 'unknown'}）。`);
    return 2;
  } finally {
    await sql?.end({ timeout: 5 });
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exit(await main(process.argv.slice(2)));
}
