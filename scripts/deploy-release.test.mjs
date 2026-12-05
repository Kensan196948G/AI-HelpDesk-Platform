import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * deploy-release.sh の入力ガード。
 *
 * 2026-11-11 の Staging 配備では、`--env-file` に release メタ情報だけの
 * `current/release.env`（DATABASE_URL を含まない）を渡したため、build 後の
 * migrate で停止した。`--unit-template` を付けない呼び出しでも、build 前に
 * 同じ誤りを検出できることを確認する（実 build は行わない）。
 */
const root = path.resolve(import.meta.dirname, '..');
const script = path.join(root, 'scripts', 'deploy-release.sh');
const ref = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const dirs = [];

function prepare(envContent) {
  const dir = mkdtempSync(path.join(tmpdir(), 'aihd-deploy-guard-'));
  dirs.push(dir);
  const envFile = path.join(dir, 'env');
  writeFileSync(envFile, envContent, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  const releaseRoot = path.join(dir, 'releases-root');
  mkdirSync(releaseRoot);
  return { envFile, releaseRoot };
}

function run(flag, envFile, releaseRoot) {
  return spawnSync(
    'bash',
    [
      script,
      '--repo',
      root,
      '--ref',
      ref,
      '--root',
      releaseRoot,
      '--env-file',
      envFile,
      '--unit',
      'test-unit',
      '--health-port',
      '19999',
      ...(flag ? [flag] : []),
    ],
    { cwd: root, encoding: 'utf8', timeout: 15_000 },
  );
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('deploy-release.sh: DATABASE_URL の事前ガード', () => {
  it.each(['--migrate', '--seed', ''])(
    '"%s" は DATABASE_URL のない env file を build 前に拒否する',
    (flag) => {
      const { envFile, releaseRoot } = prepare('SESSION_SECRET=test-only\n');
      const result = run(flag, envFile, releaseRoot);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('lacks DATABASE_URL');
    },
  );
});

describe('deploy-release.sh: 切替前の migration 確認', () => {
  // 関数の定義だけを取り出し、fail / record_deploy と確認スクリプトを差し替えて実行する。
  const body = /^verify_migrations\(\) \{\n[\s\S]*?\n\}$/m.exec(readFileSync(script, 'utf8'))?.[0];

  function verify({ checkerExit, isCurrent = false }) {
    const dir = mkdtempSync(path.join(tmpdir(), 'aihd-deploy-verify-'));
    dirs.push(dir);
    const release = path.join(dir, 'release');
    mkdirSync(path.join(release, 'scripts'), { recursive: true });
    writeFileSync(
      path.join(release, 'scripts', 'run-with-env-file.mjs'),
      `process.exit(${checkerExit ?? 0})`,
    );
    if (checkerExit !== null) {
      writeFileSync(path.join(release, 'scripts', 'check-migrations.mjs'), '');
    }
    const harness = [
      'set -euo pipefail',
      'fail() { echo "FAIL: $1" >&2; exit 1; }',
      'note() { echo "$1"; }',
      'record_deploy() { echo "RECORD $1"; }',
      body,
      'verify_migrations',
      'echo SWITCH',
    ].join('\n');
    const result = spawnSync('bash', ['-c', harness], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        RELEASE_DIR: release,
        PREVIOUS: isCurrent ? release : '',
        ENV_FILE: path.join(dir, 'env'),
      },
    });
    return { ...result, kept: existsSync(release) };
  }

  it('関数を取り出せる', () => {
    expect(body).toBeDefined();
  });

  it('適用済みなら切替へ進み、release を残す', () => {
    const result = verify({ checkerExit: 0 });
    expect(result.stdout).toContain('SWITCH');
    expect(result.kept).toBe(true);
  });

  it.each([1, 2])('確認が終了値 %i なら切り替えず、記録して release を消す', (code) => {
    const result = verify({ checkerExit: code });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('RECORD migration-check-failed');
    expect(result.stdout).not.toContain('SWITCH');
    expect(result.kept).toBe(false);
  });

  it('current が指す release は消さない', () => {
    const result = verify({ checkerExit: 1, isCurrent: true });
    expect(result.status).toBe(1);
    expect(result.kept).toBe(true);
  });

  it('確認スクリプトの無い古い commit は省略して進む', () => {
    const result = verify({ checkerExit: null });
    expect(result.stdout).toContain('skipped');
    expect(result.stdout).toContain('SWITCH');
  });
});

describe('deploy-release.sh: 古い release の世代整理', () => {
  const body = readFileSync(script, 'utf8').match(/^prune_releases\(\) \{\n[\s\S]*?^\}$/m)?.[0];

  function prune(keep) {
    const dir = mkdtempSync(path.join(tmpdir(), 'aihd-deploy-prune-'));
    dirs.push(dir);
    const releases = path.join(dir, 'releases');
    const names = ['1-oldest', '2-older', '3-previous', '4-current'];
    for (const [i, name] of names.entries()) {
      mkdirSync(path.join(releases, name), { recursive: true });
      const at = new Date(Date.UTC(2026, 0, i + 1));
      utimesSync(path.join(releases, name), at, at);
    }
    symlinkSync(path.join(releases, '4-current'), path.join(dir, 'current'));
    const result = spawnSync(
      'bash',
      [
        '-c',
        `set -euo pipefail\nnote() { :; }\nROOT=$1 KEEP=$2 PREVIOUS=$3\n${body}\nprune_releases`,
        'bash',
        dir,
        String(keep),
        path.join(releases, '3-previous'),
      ],
      { encoding: 'utf8', timeout: 15_000 },
    );
    return { status: result.status, left: readdirSync(releases).sort() };
  }

  it('--keep の世代数だけ新しい release を残す', () => {
    expect(prune(3)).toEqual({ status: 0, left: ['2-older', '3-previous', '4-current'] });
  });

  it('--keep 1 でも current と直前の release は残す', () => {
    expect(prune(1)).toEqual({ status: 0, left: ['3-previous', '4-current'] });
  });
});
