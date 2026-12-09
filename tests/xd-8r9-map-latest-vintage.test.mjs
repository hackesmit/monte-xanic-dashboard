// tests/xd-8r9-map-latest-vintage.test.mjs
// xd-8r9: with several vintages in the filter, the Mapa picked the latest row
// per lot across vintages (most daysPostCrush), so a 2024 row at day 40 beat
// the 2025 row at day 10, and aggregateBySection(…, 2025) then dropped the lot:
// MX-5B read "Sin datos" for 2025 although it has 2025 samples.
// MapStore.latestByLot filters to the map vintage before picking the latest.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MapStore } from '../js/maps.js';

const berry = [
  { lotCode: 'CSMX-5B', vintage: 2025, daysPostCrush: 10, brix: 22 },
  { lotCode: 'CSMX-5B', vintage: 2024, daysPostCrush: 40, brix: 25 },
];

test('xd-8r9 the map vintage keeps a lot whose latest reading overall is from another vintage', () => {
  MapStore.aggregateBySection(MapStore.latestByLot(berry, 2025), 2025);
  assert.deepEqual(Object.keys(MapStore.sectionData), ['MX-5B']);
  assert.equal(MapStore.sectionData['MX-5B'].brix, 22);
});

test('xd-8r9 latestByLot picks the most days post crush within the vintage and adds the map aliases', () => {
  const rows = MapStore.latestByLot([...berry,
    { lotCode: 'CSMX-5B', vintage: 2025, daysPostCrush: 15, brix: 23, berryFW: 1.2 },
    { vintage: 2025, daysPostCrush: 99 }], 2025);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].brix, 23);
  assert.equal(rows[0].fieldLot, 'CSMX-5B');
  assert.equal(rows[0].vintageYear, 2025);
  assert.equal(rows[0].berryAvgWeight, 1.2);
});

test('xd-8r9 with no map vintage the latest across all rows still wins', () => {
  const rows = MapStore.latestByLot(berry, null);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].vintage, 2024);
});

test('xd-8r9 the app map branch uses MapStore.latestByLot, not its own copy', () => {
  const src = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(src, /MapStore\.aggregateBySection\(MapStore\.latestByLot\(cleanBerry, vintage\), vintage\)/);
});
