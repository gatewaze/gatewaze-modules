import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { scraperWriteGate } from '../../lib/admin-gate.ts';
import { registerRoutes } from '../../api.ts';

const SECRET = 'test-secret-for-admin-gate';

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  delete process.env.SUPABASE_JWT_SECRET;
  delete process.env.GATEWAZE_TEST_DISABLE_AUTH;
});

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function sign(claims, secret = SECRET) {
  const head = b64url({ alg: 'HS256', typ: 'JWT' });
  const body = b64url(claims);
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

const USER = '00000000-0000-0000-0000-0000000000a1';
const future = () => Math.floor(Date.now() / 1000) + 3600;

/** Profiles by user id; `throws` / `error` simulate a failing lookup. */
function lookupFrom(profile, { error = null, throws = false } = {}) {
  return async () => {
    if (throws) throw new Error('db down');
    return { data: profile, error };
  };
}

/**
 * Runs one request through a gate and reports whether the route would have run.
 * Used both for gates built here and for the one registerRoutes() mounts.
 */
async function drive(gate, req) {
  let status = 200;
  let body;
  const res = {
    status(n) { status = n; return this; },
    json(b) { body = b; return this; },
  };
  let reached = false;
  await new Promise((resolve) => {
    gate(req, res, () => { reached = true; resolve(); });
    // The deny paths never call next(); give the async chain time to respond.
    setTimeout(resolve, 50);
  });
  return { reached, status, body };
}

/**
 * Builds a gate and runs one request through it. `verifyClient` is what the
 * gate gets for cloud (non-HS256) tokens: a client, null, or an Error to throw.
 * `seenUserIds` collects the user id the admin lookup was asked about.
 */
async function run(method, { token, cookie, profile = null, lookupOpts, verifyClient = null, seenUserIds } = {}) {
  const lookup = lookupFrom(profile, lookupOpts);
  const gate = scraperWriteGate(
    () => {
      if (verifyClient instanceof Error) throw verifyClient;
      return verifyClient;
    },
    async (userId) => {
      seenUserIds?.push(userId);
      return lookup(userId);
    },
  );
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  return drive(gate, { method, headers });
}

test('reads and CORS preflights pass without a token', async () => {
  for (const m of ['GET', 'HEAD', 'OPTIONS']) {
    const r = await run(m);
    assert.equal(r.reached, true, m);
  }
});

test('every write method is refused without a token', async () => {
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const r = await run(m);
    assert.equal(r.reached, false, m);
    assert.equal(r.status, 401, m);
    assert.equal(typeof r.body.error, 'string', 'error is a string, as the admin UI expects');
  }
});

test('a valid admin session sent only as a cookie is refused (no CSRF path)', async () => {
  const token = sign({ sub: USER, exp: future() });
  const cookie = `sb-data-auth-token=${encodeURIComponent(JSON.stringify({ access_token: token }))}`;
  const r = await run('POST', { cookie, profile: { role: 'admin', is_active: true } });
  assert.equal(r.reached, false);
  assert.equal(r.status, 401);
});

test('a forged or expired token is refused', async () => {
  const forged = await run('POST', { token: sign({ sub: USER, exp: future() }, 'wrong-secret'), profile: { role: 'admin', is_active: true } });
  assert.equal(forged.reached, false);
  assert.equal(forged.status, 401);

  const expired = await run('POST', { token: sign({ sub: USER, exp: 1 }), profile: { role: 'admin', is_active: true } });
  assert.equal(expired.reached, false);
  assert.equal(expired.status, 401);
});

test('a signed-in user who is not an active admin is refused', async () => {
  const token = sign({ sub: USER, exp: future() });
  for (const profile of [null, { role: 'portal_manager', is_active: true }, { role: 'admin', is_active: false }, { role: 'admin', is_active: null }]) {
    const r = await run('POST', { token, profile });
    assert.equal(r.reached, false, JSON.stringify(profile));
    assert.equal(r.status, 403, JSON.stringify(profile));
  }
});

test('a failing admin lookup denies rather than allows', async () => {
  const token = sign({ sub: USER, exp: future() });
  const errored = await run('POST', { token, lookupOpts: { error: { message: 'x' } } });
  assert.equal(errored.reached, false);
  assert.equal(errored.status, 500);

  const threw = await run('POST', { token, lookupOpts: { throws: true } });
  assert.equal(threw.reached, false);
  assert.equal(threw.status, 500);
});

test('admins and editors get through', async () => {
  const token = sign({ sub: USER, exp: future() });
  for (const role of ['super_admin', 'admin', 'editor']) {
    const r = await run('POST', { token, profile: { role, is_active: true } });
    assert.equal(r.reached, true, role);
  }
});

test('the gate is registered first and covers every write route', async () => {
  const calls = [];
  const app = {};
  for (const m of ['use', 'get', 'post', 'put', 'patch', 'delete']) {
    app[m] = (path, ...handlers) => { calls.push({ method: m, path, handlers }); return app; };
  }
  registerRoutes(app, { projectRoot: process.cwd() });

  assert.equal(calls[0].method, 'use');
  assert.equal(calls[0].path, '/api/scrapers');

  // The handler mounted there must actually be the gate, not just something at
  // the right path: an unauthenticated write sent through it must be refused.
  const mounted = calls[0].handlers[0];
  assert.equal(typeof mounted, 'function');
  const r = await drive(mounted, { method: 'POST', headers: {} });
  assert.equal(r.reached, false);
  assert.equal(r.status, 401);
  const writes = calls.filter((c) => ['post', 'put', 'patch', 'delete'].includes(c.method));
  assert.ok(writes.length > 0);
  for (const w of writes) {
    assert.ok(
      w.path === '/api/scrapers' || w.path.startsWith('/api/scrapers/'),
      `${w.method.toUpperCase()} ${w.path} is outside the gated /api/scrapers prefix`,
    );
  }
});

// ── Cloud (non-HS256) tokens ────────────────────────────────────────────────
// These can't be verified locally, so the gate must ask Supabase Auth and use
// only the identity it returns. The token's own payload is attacker-written.

const ATTACKER = '00000000-0000-0000-0000-00000000bad1';
const VERIFIED = '00000000-0000-0000-0000-0000000000a1';

/** An unverifiable token: any non-HS256 header, any payload, junk signature. */
function cloudToken(alg = 'ES256', sub = ATTACKER) {
  return `${b64url({ alg, typ: 'JWT' })}.${b64url({ sub, exp: future() })}.c2lnbmF0dXJl`;
}

function verifyClientReturning(result) {
  return { auth: { getUser: async () => result } };
}

test('a cloud token is authorized as the user Supabase verifies, not its own sub', async () => {
  const seenUserIds = [];
  const r = await run('POST', {
    token: cloudToken(),
    verifyClient: verifyClientReturning({ data: { user: { id: VERIFIED } }, error: null }),
    profile: { role: 'admin', is_active: true },
    seenUserIds,
  });
  assert.equal(r.reached, true);
  assert.deepEqual(seenUserIds, [VERIFIED], 'admin lookup must use the server-verified id');
});

test('a cloud token is refused whenever Supabase verification does not succeed', async () => {
  const cases = {
    'no verify client': null,
    'verify client cannot be built': new Error('no supabase config'),
    'getUser returns an error': verifyClientReturning({ data: null, error: { message: 'bad jwt' } }),
    'getUser returns no user': verifyClientReturning({ data: { user: null }, error: null }),
    'getUser throws': { auth: { getUser: async () => { throw new Error('network'); } } },
  };
  for (const [name, verifyClient] of Object.entries(cases)) {
    for (const alg of ['ES256', 'none', 'RS256']) {
      const r = await run('POST', { token: cloudToken(alg), verifyClient, profile: { role: 'admin', is_active: true } });
      assert.equal(r.reached, false, `${name} / alg=${alg}`);
      assert.equal(r.status, 401, `${name} / alg=${alg}`);
    }
  }
});

test('an HS256 token is refused when no JWT secret is configured', async () => {
  const token = sign({ sub: USER, exp: future() });
  delete process.env.JWT_SECRET;
  delete process.env.SUPABASE_JWT_SECRET;
  const r = await run('POST', { token, profile: { role: 'admin', is_active: true } });
  assert.equal(r.reached, false);
  assert.equal(r.status, 401);
});

test('the test-only auth bypass does nothing in production', async () => {
  const before = process.env.NODE_ENV;
  process.env.GATEWAZE_TEST_DISABLE_AUTH = '1';
  process.env.NODE_ENV = 'production';
  try {
    const noToken = await run('POST');
    assert.equal(noToken.reached, false);
    assert.equal(noToken.status, 401);

    const nonAdmin = await run('POST', { token: sign({ sub: USER, exp: future() }), profile: null });
    assert.equal(nonAdmin.reached, false);
    assert.equal(nonAdmin.status, 403);
  } finally {
    if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before;
    delete process.env.GATEWAZE_TEST_DISABLE_AUTH;
  }
});
