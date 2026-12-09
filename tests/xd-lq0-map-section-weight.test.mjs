// tests/xd-lq0-map-section-weight.test.mjs
// xd-lq0: the Mapa section averages follow the KPI cards' weighting policy
// (js/aggregations.js weightedMeanStats): tonnage-weighted only when every lot
// with a value has a tonnage, else a plain mean. A lot with no tonnage used to
// count as 1 t, so 20 Bx (no tonnage) + 30 Bx (100 t) drew 29.9 on the map
// while the KPI cards said 25.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MapStore } from '../js/maps.js';
import { weightedMeanStats } from '../js/aggregations.js';

const lot = (lotCode, brix, _weight) => ({ lotCode, fieldLot: lotCode, vintage: 2025, brix, _weight,
  variety: 'Cabernet Sauvignon', appellation: 'Monte Xanic (VDG)' });

test('xd-lq0 a section with a lot of unknown tonnage takes the plain mean, as the KPI cards do', () => {
  const rows = [lot('CSMX-5B', 20, null), lot('CSMX-5B-1', 30, 100)];
  MapStore.aggregateBySection(rows, 2025);
  const d = MapStore.sectionData['MX-5B'];
  assert.equal(d.brix, 25);
  assert.equal(d.brix, weightedMeanStats(rows, 'brix').mean);
  assert.equal(d.unweighted, true);
});

test('xd-lq0 a section where every lot has tonnage stays tonnage-weighted', () => {
  MapStore.aggregateBySection([lot('CSMX-5B', 20, 300), lot('CSMX-5B-1', 30, 100)], 2025);
  const d = MapStore.sectionData['MX-5B'];
  assert.equal(d.brix, 22.5);
  assert.equal(d.unweighted, false);
});

test('xd-lq0 a field no lot measured is null and does not mark the section unweighted', () => {
  MapStore.aggregateBySection([lot('CSMX-5B', 20, 300)], 2025);
  const d = MapStore.sectionData['MX-5B'];
  assert.equal(d.tANT, null);
  assert.equal(d.unweighted, false);
});
