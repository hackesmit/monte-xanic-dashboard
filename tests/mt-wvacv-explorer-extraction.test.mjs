// hq-wvacv: Explorador "Extractabilidad ANT" (Explorer._computeDerived) paired
// a berry sample with the first wine of its berryToWine list whatever the
// vintage, and divided by tANT with no zero guard, so a 0 tANT gave Infinity
// and broke the y axis. The Extracción chart (Charts._buildExtractionPairs)
// pairs by vintage, skips tANT <= 0 and takes the highest wine antoWX; the
// Explorador now gives the same answer. Synthetic codes and values only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Explorer } from '../js/explorer.js';
import { CONFIG } from '../js/config.js';
import { DataStore } from '../js/dataLoader.js';

const LOTE = 'ZZTEST-1';
const saved = { map: CONFIG.berryToWine, wine: DataStore.wineRecepcion };

function run(berry, wines) {
  CONFIG.berryToWine = { [LOTE]: ['24ZZTEST-1', '25ZZTEST-1'] };
  DataStore.wineRecepcion = wines;
  try {
    return Explorer._computeDerived(berry, 'berry').map(o => o.antExtractability);
  } finally {
    CONFIG.berryToWine = saved.map;
    DataStore.wineRecepcion = saved.wine;
  }
}

test('a zero tANT gives no extractability, never Infinity', () => {
  const out = run([{ lotCode: LOTE, vintage: 2025, tANT: 0 }],
                  [{ codigoBodega: '25ZZTEST-1', antoWX: 500 }]);
  assert.deepEqual(out, [null]);
});

test('a berry sample pairs with the wine of its own vintage', () => {
  const out = run([{ lotCode: LOTE, vintage: 2025, tANT: 1000 }],
                  [{ codigoBodega: '24ZZTEST-1', antoWX: 200 },
                   { codigoBodega: '25ZZTEST-1', antoWX: 500 }]);
  assert.deepEqual(out, [50]);
});

test('no wine of the same vintage gives no extractability', () => {
  const out = run([{ lotCode: LOTE, vintage: 2023, tANT: 1000 }],
                  [{ codigoBodega: '24ZZTEST-1', antoWX: 200 }]);
  assert.deepEqual(out, [null]);
});

test('the highest antoWX of the wine wins, as in the Extracción chart', () => {
  const out = run([{ lotCode: LOTE, vintage: 2025, tANT: 1000 }],
                  [{ codigoBodega: '25ZZTEST-1', antoWX: 300 },
                   { codigoBodega: '25ZZTEST-1', antoWX: 600 }]);
  assert.deepEqual(out, [60]);
});
