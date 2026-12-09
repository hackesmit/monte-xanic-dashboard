// tests/xd-3si-nonstring-token.test.mjs
// xd-3si: verifyToken called token.split on whatever it was given, so
// POST /api/logout { token: 123 } (or an object or array) threw past the route
// and answered a platform 500 instead of the route's own 401 JSON. No auth
// bypass, but every caller now gets a plain 401 for a non-string token.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.SESSION_SECRET = 'xd-3si-test-secret';
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';

const { verifyToken } = await import('../api/_lib/verifyToken.js');
const { default: logout } = await import('../api/logout.js');

const NO_STRING = [123, -1, true, {}, { split: 'x' }, ['a.b'], [1, 2]];
const realFetch = globalThis.fetch;

function makeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() {},
  };
}

describe('xd-3si - a non-string token is refused with 401, never thrown', () => {
  afterEach(() => { globalThis.fetch = realFetch; });

  it('verifyToken returns 401 for each non-string token, with or without the blacklist check', async () => {
    let fetches = 0;
    globalThis.fetch = async () => { fetches++; return { ok: true, json: async () => [] }; };
    for (const t of NO_STRING) {
      for (const checkBlacklist of [true, false]) {
        const r = await verifyToken(t, { checkBlacklist });
        assert.deepEqual(r, { error: 'Unauthorized', status: 401 }, JSON.stringify(t));
      }
    }
    assert.equal(fetches, 0, 'no blacklist query for a token that is not a string');
  });

  it('POST /api/logout with a non-string token answers its own 401 JSON and writes nothing', async () => {
    let fetches = 0;
    globalThis.fetch = async () => { fetches++; return { ok: true, status: 201, text: async () => '' }; };
    let n = 0;
    for (const token of NO_STRING) {
      const res = makeRes();
      await logout({ method: 'POST', url: '/api/logout', headers: { 'x-real-ip': `10.9.9.${n++}` },
        socket: { remoteAddress: '127.0.0.1' }, body: { token } }, res);
      assert.equal(res.statusCode, 401, JSON.stringify(token));
      assert.deepEqual(res.body, { ok: false });
    }
    assert.equal(fetches, 0, 'no blacklist write for a refused token');
  });
});
