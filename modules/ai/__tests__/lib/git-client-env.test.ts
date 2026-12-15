/**
 * The container entrypoint supplies the module GitHub token to git as
 * GIT_CONFIG_* env vars (gatewaze docker/shared/git-auth.sh), not in
 * ~/.gitconfig. runGit builds a minimal env, so it must carry those vars
 * over or every private skill/recipe source fails with
 * "could not read Username for 'https://github.com'".
 *
 * The runGit cases spawn the real git binary but touch no network: they
 * only ask git which config it sees.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitError, inheritedGitConfigEnv, redactUrlCredentials, runGit } from '../../lib/skills/git-client';

const REWRITE_KEY = 'url.https://x-token:test-token@github.com/.insteadOf';
const REWRITE_VALUE = 'https://github.com/';

describe('inheritedGitConfigEnv', () => {
  it('copies every pair up to GIT_CONFIG_COUNT', () => {
    expect(
      inheritedGitConfigEnv({
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'http.proxy',
        GIT_CONFIG_VALUE_0: 'http://proxy:3128',
        GIT_CONFIG_KEY_1: REWRITE_KEY,
        GIT_CONFIG_VALUE_1: REWRITE_VALUE,
        GIT_CONFIG_KEY_2: 'ignored.beyond',
        GIT_CONFIG_VALUE_2: 'count',
        UNRELATED: 'x',
      }),
    ).toEqual({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.proxy',
      GIT_CONFIG_VALUE_0: 'http://proxy:3128',
      GIT_CONFIG_KEY_1: REWRITE_KEY,
      GIT_CONFIG_VALUE_1: REWRITE_VALUE,
    });
  });

  it('reads a zero-padded count as decimal', () => {
    const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: '08' };
    for (let i = 0; i < 8; i++) {
      env[`GIT_CONFIG_KEY_${i}`] = `k.v${i}`;
      env[`GIT_CONFIG_VALUE_${i}`] = String(i);
    }
    expect(inheritedGitConfigEnv(env).GIT_CONFIG_COUNT).toBe('8');
  });

  it('returns nothing without a valid count', () => {
    expect(inheritedGitConfigEnv({})).toEqual({});
    expect(inheritedGitConfigEnv({ GIT_CONFIG_COUNT: 'abc', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' })).toEqual({});
    expect(inheritedGitConfigEnv({ GIT_CONFIG_COUNT: '-1' })).toEqual({});
    expect(inheritedGitConfigEnv({ GIT_CONFIG_COUNT: '0' })).toEqual({});
  });

  it('drops incomplete pairs and renumbers the rest', () => {
    expect(
      inheritedGitConfigEnv({
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'a.b',
        // VALUE_0 missing
        GIT_CONFIG_KEY_2: REWRITE_KEY,
        GIT_CONFIG_VALUE_2: REWRITE_VALUE,
      }),
    ).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: REWRITE_KEY,
      GIT_CONFIG_VALUE_0: REWRITE_VALUE,
    });
  });

  it('caps the count', () => {
    const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: '100000' };
    for (let i = 0; i < 100; i++) {
      env[`GIT_CONFIG_KEY_${i}`] = `k.v${i}`;
      env[`GIT_CONFIG_VALUE_${i}`] = String(i);
    }
    expect(inheritedGitConfigEnv(env).GIT_CONFIG_COUNT).toBe('64');
  });
});

describe('runGit env', () => {
  const saved: Record<string, string | undefined> = {};
  const keys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];

  beforeEach(() => {
    for (const k of keys) saved[k] = process.env[k];
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = REWRITE_KEY;
    process.env.GIT_CONFIG_VALUE_0 = REWRITE_VALUE;
  });

  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const urlConfig = async (authToken?: string) => {
    try {
      const r = await runGit(['config', '--get-regexp', '^url\\.'], {
        timeoutMs: 10_000,
        ...(authToken ? { authToken } : {}),
      });
      return r.stdout;
    } catch {
      // git config exits 1 when nothing matches.
      return '';
    }
  };

  it('passes the entrypoint rewrite to git when the source has no token', async () => {
    expect(await urlConfig()).toContain('x-token:test-token@github.com');
  });

  it('leaves the rewrite out when the source has its own token', async () => {
    expect(await urlConfig('source-token')).not.toContain('x-token:test-token@github.com');
  });
});

describe('redactUrlCredentials', () => {
  it('masks userinfo in URLs and leaves the rest', () => {
    expect(
      redactUrlCredentials("fatal: unable to access 'https://x-token:ghp_abc123@github.com/o/r.git/': 403"),
    ).toBe("fatal: unable to access 'https://***@github.com/o/r.git/': 403");
    expect(redactUrlCredentials('see http://user@host/x and https://github.com/o/r')).toBe(
      'see http://***@host/x and https://github.com/o/r',
    );
  });

  it('is applied to the stderr git returns in a GitError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gw-git-client-test-'));
    try {
      await runGit(['init', '-q'], { cwd: dir, timeoutMs: 10_000 });
      // show-ref echoes an invalid ref back on stderr verbatim.
      const err = await runGit(['show-ref', '--verify', 'https://x-token:ghp_secret@github.com/o/r'], {
        cwd: dir,
        timeoutMs: 10_000,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GitError);
      const ge = err as GitError;
      expect(ge.stderr).toContain('https://***@github.com/o/r');
      expect(`${ge.message}${ge.stderr}`).not.toContain('ghp_secret');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
