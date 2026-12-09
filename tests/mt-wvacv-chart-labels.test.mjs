// hq-wvacv: three label defects in js/charts.js.
// 1. The prediction mini-charts labelled ANT "mg/L"; tANT is ppm (ppm ME)
//    in every other label of the dashboard.
// 2. Their tooltip dates printed the day before in America/Tijuana, because
//    t0 is the first sample's day at UTC midnight.
// 3. The harvest timeline axis runs past 30 Nov but its month list stopped at
//    Nov, so a December tick read "7 " with no month.
// npm test runs this file in Etc/UTC and America/Tijuana.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Charts } from '../js/charts.js';

test('prediction chart ANT unit is ppm, Brix stays °Bx', () => {
  assert.equal(Charts._predUnit('ant'), 'ppm');
  assert.equal(Charts._predUnit('brix'), '°Bx');
  assert.equal(Charts._predUnit('ph'), '');
});

test('prediction chart tooltip date is the sample day in any zone', () => {
  const t0 = Date.parse('2026-08-20');
  assert.match(Charts._predFecha(t0, 0, { day: 'numeric', month: 'short' }), /^20 ago/);
  assert.match(Charts._predFecha(t0, 3, { day: 'numeric', month: 'short' }), /^23 ago/);
});

test('harvest timeline labels a December day with its month', () => {
  assert.equal(Charts._harvestDayLabel(2025, 1), '1 Jul');
  assert.equal(Charts._harvestDayLabel(2025, 153), '30 Nov');
  assert.equal(Charts._harvestDayLabel(2025, 160), '7 Dic');
});
