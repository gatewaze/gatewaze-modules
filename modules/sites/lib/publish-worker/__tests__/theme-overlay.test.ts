/**
 * Tests for the sites theme-overlay URL helpers. The theme URL is
 * admin-configurable, so these pin down that the platform's
 * GITHUB_TOKEN is only ever attached to github.com.
 */

import { describe, expect, it } from 'vitest';
import { injectTokenInUrl, redactToken } from '../theme-overlay.js';

describe('injectTokenInUrl', () => {
  it('injects token into https github url', () => {
    expect(injectTokenInUrl('https://github.com/foo/bar.git', 'ghp_x')).toBe(
      'https://x-access-token:ghp_x@github.com/foo/bar.git',
    );
  });
  it('matches the github.com host case-insensitively', () => {
    expect(injectTokenInUrl('https://GitHub.com/foo/bar.git', 'ghp_x')).toBe(
      'https://x-access-token:ghp_x@github.com/foo/bar.git',
    );
  });
  it('leaves scp-style ssh urls alone', () => {
    expect(injectTokenInUrl('git@github.com:foo/bar.git', 'ghp_x')).toBe('git@github.com:foo/bar.git');
  });
  it('leaves credentialed urls alone (idempotent)', () => {
    expect(injectTokenInUrl('https://x-access-token:tok@github.com/foo/bar.git', 'tok2')).toBe(
      'https://x-access-token:tok@github.com/foo/bar.git',
    );
  });
  it('passes through unchanged when no token', () => {
    expect(injectTokenInUrl('https://github.com/foo/bar.git', undefined)).toBe('https://github.com/foo/bar.git');
  });

  const untouched = [
    'https://evil.example/foo/bar.git',
    'https://github.com.evil.example/foo/bar.git',
    'https://evilgithub.com/foo/bar.git',
    'https://gist.github.com/foo/bar.git',
    'https://github.com@evil.example/foo/bar.git',
    'https://github.com:8443/foo/bar.git',
    'http://github.com/foo/bar.git',
    'ssh://git@github.com/foo/bar.git',
    'not a url',
  ];
  for (const url of untouched) {
    it(`does not attach the token to ${url}`, () => {
      const result = injectTokenInUrl(url, 'ghp_x');
      expect(result).toBe(url);
      expect(result).not.toContain('ghp_x');
    });
  }
});

describe('redactToken', () => {
  it('removes the token from git stderr', () => {
    const stderr = "fatal: unable to access 'https://x-access-token:ghp_x@github.com/foo/bar.git/'";
    expect(redactToken(stderr, 'ghp_x')).not.toContain('ghp_x');
  });
  it('removes the percent-encoded form', () => {
    expect(redactToken(`https://x-access-token:${encodeURIComponent('a/b+c')}@github.com/`, 'a/b+c')).not.toContain(
      'a%2Fb%2Bc',
    );
  });
  it('passes text through when there is no token', () => {
    expect(redactToken('fatal: nope', undefined)).toBe('fatal: nope');
  });
});
