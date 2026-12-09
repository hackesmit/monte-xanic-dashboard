// hq-wvacv: cumulative GDD and rainfall walk the season one calendar day at a
// time. The walk used `new Date('YYYY-MM-DD')` (UTC midnight) and advanced it
// with local setDate, so in America/Tijuana the clock hour moved by one when
// daylight saving ended (first Sunday of November) and the last day of any
// range past that date fell out of the sum. npm test runs this file in both
// Etc/UTC and America/Tijuana (scripts/test-zones.mjs); it failed only in the
// second zone before the fix.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WeatherStore } from '../js/weather.js';

function fillSeason(endIso, { temp = 20, rain = 1 } = {}) {
  WeatherStore.data = [];
  WeatherStore._byDate = {};
  WeatherStore._gddCache = {};
  const end = Date.parse(`${endIso}T00:00:00Z`);
  for (let t = Date.parse('2025-07-01T00:00:00Z'); t <= end; t += 86_400_000) {
    const date = new Date(t).toISOString().slice(0, 10);
    const row = { date, location: 'VDG', temp_avg: temp, rainfall_mm: rain };
    WeatherStore.data.push(row);
    WeatherStore._byDate[date] = { VDG: row };
  }
}

// Days from 2025-07-01 to the given day, both ends included.
const daysThrough = (iso) =>
  (Date.parse(`${iso}T00:00:00Z`) - Date.parse('2025-07-01T00:00:00Z')) / 86_400_000 + 1;

describe('hq-wvacv: season walk across the end of daylight saving', () => {
  for (const iso of ['2025-10-31', '2025-11-05', '2025-12-15']) {
    it(`GDD through ${iso} counts every day`, () => {
      fillSeason(iso);
      // 20 C average, base 10: 10 degree days per day.
      assert.equal(WeatherStore.getCumulativeGDD(iso, 'Valle de Guadalupe'), daysThrough(iso) * 10);
    });

    it(`rainfall through ${iso} counts every day`, () => {
      fillSeason(iso);
      assert.equal(WeatherStore.getCumulativeRainfall(iso, 2025, 'Valle de Guadalupe'), daysThrough(iso));
    });
  }
});
