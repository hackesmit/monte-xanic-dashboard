// hq-wvacv: computeOne anchors recommendedDate and brixWindowCloses at the last
// sample's day, parsed from 'YYYY-MM-DD' as UTC midnight. The cards printed
// them with toLocaleDateString in the browser zone, so in America/Tijuana
// (UTC-7) every date read one day early ("19 ago" for 2026-08-20 + 0 days).
// fechaPrediccion prints the calendar day the model means, in any zone.
// npm test runs this in Etc/UTC and America/Tijuana.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fechaPrediccion } from '../js/prediction.js';

const DIA = 86_400_000;
const ancla = Date.parse('2026-08-20');

test('a prediction anchored on 2026-08-20 + 0 days prints 20 ago', () => {
  assert.match(fechaPrediccion(new Date(ancla), { day: 'numeric', month: 'short' }), /^20 ago/);
});

test('a fractional ETA prints the day it falls in, not the day before', () => {
  assert.match(fechaPrediccion(new Date(ancla + 5.2 * DIA), { day: 'numeric', month: 'short' }), /^25 ago/);
});

test('the long detail format also prints the model day', () => {
  const s = fechaPrediccion(new Date(ancla), { weekday: 'long', day: 'numeric', month: 'long' });
  assert.match(s, /jueves/);
  assert.match(s, /20 de agosto/);
});

test('null stays null', () => {
  assert.equal(fechaPrediccion(null, { day: 'numeric' }), null);
});
