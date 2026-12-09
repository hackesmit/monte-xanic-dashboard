// MT.62 - The create path runs the same row guard as the edit path (xd-1lg).
//
// /api/row has refused a negative sanitary count since xd-b0o (validateRow,
// js/validation.js), but /api/upload, which creates every Mediciones row (the
// form's save and the Pre-recepción upload) and the WineXRay sync, writes
// through api/_lib/upsertRows.js, which never called it. The DB has no CHECK
// on these columns, so a health_picadura of -500 was stored and its negative
// damage share could win the cleanest sanitary bucket.
//
// These tests drive the real upsertRows with a stubbed fetch and assert a bad
// row is refused with a 400 BEFORE anything is sent upstream, while a good row
// still goes through.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'https://stub.invalid';
process.env.SUPABASE_SERVICE_KEY = 'stub';

const { upsertRows } = await import('../api/_lib/upsertRows.js');
const { COLUMN_TYPES } = await import('../js/validation.js');

let sent;
let realFetch;
beforeEach(() => {
  sent = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push(String(init?.body || ''));
    return new Response('[]', { status: 201, headers: { 'content-type': 'application/json' } });
  };
});
afterEach(() => { globalThis.fetch = realFetch; });

const medicion = (extra = {}) => ({
  medicion_code: 'T-1', vintage_year: 2025, medicion_date: '2025-08-01', ...extra,
});

describe('MT.62 upsertRows runs validateRow on the create path (xd-1lg)', () => {
  for (const col of COLUMN_TYPES.mediciones_tecnicas.nonNegativeIntCols) {
    it(`refuses a negative ${col} with a 400 and sends nothing`, async () => {
      const r = await upsertRows({ table: 'mediciones_tecnicas', rows: [medicion({ [col]: -500 })] });
      assert.equal(r.status, 400);
      assert.equal(r.body.ok, false);
      assert.match(r.body.error, new RegExp(`^Fila 1: ${col}=-500: debe ser entero no negativo$`));
      assert.equal(sent.length, 0, 'a refused batch must not reach Supabase');
    });
  }

  it('names the offending row in a multi-row batch and writes none of it', async () => {
    const rows = [medicion({ health_madura: 10 }), medicion({ medicion_code: 'T-2', health_picadura: -1 })];
    const r = await upsertRows({ table: 'mediciones_tecnicas', rows });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /^Fila 2: health_picadura=-1/);
    assert.equal(sent.length, 0);
  });

  it('refuses a non-integer count (type guard, same as /api/row)', async () => {
    const r = await upsertRows({ table: 'mediciones_tecnicas', rows: [medicion({ health_madura: 1.5 })] });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /health_madura=1.5: debe ser entero/);
    assert.equal(sent.length, 0);
  });

  it('accepts zero and null counts and writes them', async () => {
    const r = await upsertRows({
      table: 'mediciones_tecnicas',
      rows: [medicion({ health_madura: 0, health_picadura: null, health_enfermedad: 12 })],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(sent.length, 1);
  });

  it('runs the type guard on other covered tables too (wine_samples numeric)', async () => {
    const r = await upsertRows({
      table: 'wine_samples',
      rows: [{ sample_id: 'S-1', sample_date: '2025-08-01', sample_seq: 1, brix: 'abc' }],
    });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /^Fila 1: brix=abc: debe ser numérico$/);
    assert.equal(sent.length, 0);
  });

  it('leaves tables validation.js does not cover unchanged (reception_lots)', async () => {
    const r = await upsertRows({
      table: 'reception_lots',
      rows: [{ report_code: 'R-1', lot_code: 'L-1', lot_position: 1 }],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(sent.length, 1);
  });
});
