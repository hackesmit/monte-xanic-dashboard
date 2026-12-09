// xd-pee - every page /api/datos reads is in a UNIQUE order.
//
// The finding (hq-wvacv): api/datos.js paged each lab table with
// order=<col>.asc&limit=1000&offset=N, and every column but
// harvest_target_overrides.id repeats (sample_date, measurement_date,
// reception_date, reception_id, medicion_date). Postgres keeps no fixed order
// among tied rows between two LIMIT/OFFSET queries, so a row tied across a page
// edge can come back on both pages or on neither: KPIs, charts and the map then
// count a sample twice or skip it, and a reload can give another count.
//
// The fix ends every order with the table's primary key. Pinned two ways:
//   1. the handler's paged URL for each table ends its order in `id`;
//   2. each table's CREATE TABLE in sql/ declares `id` as its PRIMARY KEY, so
//      `id` really is unique (a test against the schema source, not a recall).
//
// Supabase is mocked by replacing globalThis.fetch, as in MT.85.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';

const TEST_SECRET = 'test-session-secret-for-unit-tests';
process.env.SESSION_SECRET = TEST_SECRET;
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';

const TABLAS = [
  'wine_samples', 'tank_receptions', 'reception_lots', 'prefermentativos',
  'berry_samples', 'mediciones_tecnicas', 'harvest_target_overrides',
];

function token() {
  const payloadB64 = Buffer.from(JSON.stringify({
    exp: Date.now() + 60_000, role: 'viewer', user: 'u', nonce: 'n',
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', TEST_SECRET).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

const makeRes = () => ({
  statusCode: 200, body: null, headers: {},
  setHeader(k, v) { this.headers[k] = v; },
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; },
  end() {},
});

let _n = 0;
const makeReq = (query) => ({
  method: 'GET',
  url: `/api/datos?${query}&r=${_n++}`,
  headers: { 'x-session-token': token() },
  socket: { remoteAddress: '127.0.0.1' },
});

const jsonRes = (data) => ({
  ok: true, status: 200,
  text: async () => JSON.stringify(data), json: async () => data,
});

let llamadas;
const realFetch = globalThis.fetch;

// The columns of a PostgREST order=... parameter, directions stripped.
function columnasOrden(url) {
  const orden = new URL(url).searchParams.get('order');
  assert.ok(orden, `the page has an order: ${url}`);
  return orden.split(',').map(p => p.split('.')[0]);
}

// The primary-key column a table's CREATE TABLE declares in sql/.
function clavePrimaria(tabla) {
  const dir = new URL('../sql/', import.meta.url);
  const re = new RegExp(`CREATE TABLE IF NOT EXISTS (?:public\\.)?${tabla}\\s*\\(([\\s\\S]*?)\\n\\);`, 'i');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const m = fs.readFileSync(new URL(f, dir), 'utf8').match(re);
    if (!m) continue;
    const pk = m[1].split('\n').find(l => /PRIMARY KEY/i.test(l));
    return pk?.trim().split(/\s+/)[0];
  }
  return undefined;
}

describe('xd-pee - /api/datos pages each lab table in a unique order', () => {
  beforeEach(() => {
    llamadas = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      llamadas.push(u);
      return jsonRes(u.includes('/rest/v1/token_blacklist') ? [] : [{ id: 1 }]);
    };
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  it('every table has `id` as its primary key in sql/', () => {
    for (const t of TABLAS) assert.equal(clavePrimaria(t), 'id', t);
  });

  it('every paged read ends its order in the primary key', async () => {
    const { default: handler } = await import('../api/datos.js');
    for (const t of TABLAS) {
      llamadas = [];
      const res = makeRes();
      await handler(makeReq(`tabla=${t}&desde=1000`), res);
      assert.equal(res.statusCode, 200, t);
      const lectura = llamadas.find(u => u.includes(`/rest/v1/${t}?`));
      assert.ok(lectura, `${t} was read`);
      const cols = columnasOrden(lectura);
      assert.equal(cols.at(-1), clavePrimaria(t), `${t} order ends in its primary key: ${cols.join(',')}`);
      assert.equal(new Set(cols).size, cols.length, `${t} order names no column twice`);
    }
  });

  it('the old leading column is kept, so the client sees the same row order', async () => {
    const { LECTURA } = await import('../api/datos.js');
    const antes = {
      wine_samples: 'sample_date', prefermentativos: 'measurement_date',
      tank_receptions: 'reception_date', reception_lots: 'reception_id',
      mediciones_tecnicas: 'medicion_date', harvest_target_overrides: 'id',
      berry_samples: 'sample_date',
    };
    for (const [t, col] of Object.entries(antes)) {
      assert.equal(LECTURA[t].split(',')[0].split('.')[0], col, t);
    }
  });
});
