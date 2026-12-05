import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { pendingMigrations } from './check-migrations.mjs';

const script = path.join(import.meta.dirname, 'check-migrations.mjs');
const real = path.resolve(import.meta.dirname, '..', 'db', 'migrations');
const extra = mkdtempSync(path.join(tmpdir(), 'aihd-migrations-'));
for (const file of [...readdirSync(real), '999_not_applied.sql']) {
  writeFileSync(path.join(extra, file), '');
}

function run(args, env = process.env) {
  return spawnSync('node', [script, ...args], { encoding: 'utf8', env, timeout: 30_000 });
}

afterAll(() => rmSync(extra, { recursive: true, force: true }));

describe('check-migrations: 配備前の migration 確認', () => {
  it('未適用だけを返し、DB が新しい分は無視する', () => {
    expect(pendingMigrations(['002.sql', '001.sql', 'README.md'], ['001.sql', '003.sql'])).toEqual([
      '002.sql',
    ]);
  });

  it('適用済みの DB は 0', () => {
    expect(run([]).status).toBe(0);
  });

  it('未適用があれば 1 で、ファイル名を示す', () => {
    const result = run([extra]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('999_not_applied.sql');
  });

  it('接続できなければ 2 で、接続先を表示しない', () => {
    const url = 'postgresql://someone:not-a-real-password@127.0.0.1:1/aihd_test_none';
    const result = run([], { ...process.env, DATABASE_URL: url });
    expect(result.status).toBe(2);
    expect(`${result.stdout}${result.stderr}`).not.toContain('not-a-real-password');
  });
});
