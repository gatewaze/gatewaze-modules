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

/** Runs the gate once and reports whether the route would have run. */
async function run(method, { token, cookie, profile = null, lookupOpts } = {}) {
  const gate = scraperWriteGate(() => null, lookupFrom(profile, lookupOpts));
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  const req = { method, headers };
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

test('the gate is registered first and covers every write route', () => {
  const calls = [];
  const app = {};
  for (const m of ['use', 'get', 'post', 'put', 'patch', 'delete']) {
    app[m] = (path) => { calls.push({ method: m, path }); return app; };
  }
  registerRoutes(app, { projectRoot: process.cwd() });

  assert.deepEqual(calls[0], { method: 'use', path: '/api/scrapers' });
  const writes = calls.filter((c) => ['post', 'put', 'patch', 'delete'].includes(c.method));
  assert.ok(writes.length > 0);
  for (const w of writes) {
    assert.ok(
      w.path === '/api/scrapers' || w.path.startsWith('/api/scrapers/'),
      `${w.method.toUpperCase()} ${w.path} is outside the gated /api/scrapers prefix`,
    );
  }
});
