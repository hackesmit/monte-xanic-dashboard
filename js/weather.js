// ── Weather Store: Open-Meteo API + Supabase meteorology cache ──
// Valley-specific weather for 3 locations:
//   VDG (Valle de Guadalupe), VON (Valle de Ojos Negros), SV (San Vicente)
// Harvest season: July 1 – October 31
import { todayInVineyard, VINEYARD_TZ } from './utils.js';
import { CONFIG } from './config.js';
import { DataStore } from './dataLoader.js';

export const WeatherStore = {
  data:    [],   // Flat array of all rows { date, location, temp_max, ... }
  _byDate: {},   // YYYY-MM-DD → { VDG: row, VON: row, SV: row }
  _gddCache: {},

  _FORECAST_API: 'https://api.open-meteo.com/v1/forecast',
  _TZ:       VINEYARD_TZ,   // the Open-Meteo query timezone, same one definition
  _VALLEYS:  ['VDG', 'VON', 'SV'],

  // Forecast and current-conditions cache: in-memory, 12-hour TTL (xd-5ng).
  // Forecast is keyed by `${valley}_${horizon}`, current by valley.
  _FORECAST_TTL_MS: 12 * 60 * 60 * 1000,
  _forecastCache: {},
  _currentCache: {},
  _currentInflight: {},

  // ── Load ───────────────────────────────────────────────────────

  async load() {
    if (!DataStore.supabase) return false;
    try {
      const { data, error } = await DataStore.supabase
        .from('meteorology')
        .select('*')
        .order('date', { ascending: true });
      if (error) { console.warn('[WeatherStore] load:', error.message); return false; }
      this.data    = data || [];
      this._byDate = {};
      this._gddCache = {};
      this.data.forEach(r => {
        const loc = r.location || 'VDG';
        if (!this._byDate[r.date]) this._byDate[r.date] = {};
        this._byDate[r.date][loc] = r;
      });
      return this.data.length > 0;
    } catch (e) {
      console.warn('[WeatherStore] load error:', e);
      return false;
    }
  },

  // ── Sync ───────────────────────────────────────────────────────

  _isSyncing: false,

  // "Today" as a calendar date in the vineyards' timezone. All meteorology
  // rows are stored as America/Tijuana local dates (Open-Meteo is queried
  // with that timezone), so comparing them against the UTC date would flip
  // to "tomorrow" from late afternoon local time onward.
  todayLocal() {
    return todayInVineyard();
  },

  async sync(vintages, dateRangeFn) {
    if (!DataStore.supabase || this._isSyncing) return;
    this._isSyncing = true;
    try { await this._syncInner(vintages, dateRangeFn); } finally { this._isSyncing = false; }
  },

  async _syncInner(vintages, dateRangeFn) {
    const today = this.todayLocal();
    const coords = CONFIG.valleyCoordinates || { VDG: { lat: 32.08, lon: -116.62 } };
    const rangeFn = dateRangeFn || (year => ({
      start: `${year}-07-01`,
      end: `${year}-10-31` <= today ? `${year}-10-31` : today
    }));

    // Capability comes from the schema, not from which rows happen to be loaded
    // (an empty table has no rows to inspect).
    // A probe that cannot reach the schema (network, auth, 5xx) answers null:
    // syncing on a guessed schema would pick the wrong columns and conflict key.
    const hasLocationCol = await this._probeLocationColumn();
    if (hasLocationCol === null) {
      console.warn('[WeatherStore] sync skipped: could not read the meteorology schema');
      return;
    }
    // /api/meteorologia writes on (date, location); a pre-migration table
    // (migration_overhaul unrun) has nothing it can write to.
    if (!hasLocationCol) {
      console.warn('[WeatherStore] sync skipped: meteorology has no location column');
      return;
    }

    for (const valley of this._VALLEYS) {
      const coord = coords[valley];
      if (!coord) continue;

      for (const year of vintages) {
        const { start, end } = rangeFn(year);
        if (start > today) continue;
        const gap = this._missingSpan(start, end, valley);
        if (!gap) continue;

        try {
          // The server fetches Open-Meteo, range-checks and writes; the anon
          // key has no write on meteorology (xd-0lt.2).
          const rows = await this._syncViaRoute(valley, gap.start, gap.end);
          if (!rows.length) continue;

          // Only update in-memory state after confirmed DB upsert
          rows.forEach(r => {
            if (!this._byDate[r.date]) this._byDate[r.date] = {};
            if (!this._byDate[r.date][valley]) this.data.push(r);
            this._byDate[r.date][valley] = r;
          });
        } catch (e) {
          console.warn('[WeatherStore] sync failed for', valley, year, ':', e.message);
        }
      }
    }
    this.data.sort((a, b) => a.date.localeCompare(b.date));
  },

  // Explicit probe: does meteorology have the `location` column? true when a
  // select of that column succeeds (an empty table included), false only on
  // Postgres undefined_column (42703, what PostgREST returns for a
  // pre-migration table), null when the schema could not be read after
  // retries: a network, auth or server error says nothing about the schema.
  _probeAttempts: 3,
  _probeRetryMs: 500,

  async _probeLocationColumn() {
    for (let attempt = 1; attempt <= this._probeAttempts; attempt++) {
      let error;
      try {
        ({ error } = await DataStore.supabase
          .from('meteorology')
          .select('location')
          .limit(1));
      } catch (e) {
        error = e;
      }
      if (!error) return true;
      if (error.code === '42703') return false;
      console.warn(`[WeatherStore] schema probe failed (attempt ${attempt}):`, error.message);
      if (attempt < this._probeAttempts) {
        await new Promise(r => setTimeout(r, this._probeRetryMs * attempt));
      }
    }
    return null;
  },

  // First and last day in [start, end] with no stored row for `location`,
  // or null when the range is complete.
  _missingSpan(start, end, location) {
    const sp = start.split('-').map(Number);
    const ep = end.split('-').map(Number);
    let cur = Date.UTC(sp[0], sp[1] - 1, sp[2]);
    const endMs = Date.UTC(ep[0], ep[1] - 1, ep[2]);
    let first = null, last = null;
    while (cur <= endMs) {
      const iso = new Date(cur).toISOString().split('T')[0];
      if (!(this._byDate[iso] && this._byDate[iso][location])) {
        if (!first) first = iso;
        last = iso;
      }
      cur += 86400000;
    }
    return first ? { start: first, end: last } : null;
  },

  _hasFullRange(start, end, location) {
    return this._missingSpan(start, end, location) === null;
  },

  // ── Sync route ─────────────────────────────────────────────────

  // POST /api/meteorologia: the server fetches Open-Meteo for the valley,
  // range-checks the values and upserts them with the service key, then
  // answers the rows it wrote. Throws on any failure.
  async _syncViaRoute(valley, start, end) {
    const res = await fetch('/api/meteorologia', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-session-token': DataStore._sessionToken() },
      body: JSON.stringify({ valle: valley, desde: start, hasta: end }),
    });
    let body = null;
    try { body = await res.json(); } catch { /* not JSON */ }
    if (!res.ok || !body?.ok || !Array.isArray(body.filas)) {
      throw new Error(body?.error || `HTTP ${res.status}`);
    }
    return body.filas;
  },

  // ── Forecast (Open-Meteo forecast API) ─────────────────────────

  async syncForecast(valley, horizon) {
    const loc = valley || 'VDG';
    const h = horizon === 16 ? 16 : 7;
    const key = `${loc}_${h}`;
    const now = Date.now();
    const cached = this._forecastCache[key];
    if (cached && (now - cached.fetchedAt) < this._FORECAST_TTL_MS) return cached.data;

    const coord = (CONFIG.valleyCoordinates || {})[loc];
    if (!coord) return null;

    try {
      const rows = await this._fetchForecastFromAPI(coord.lat, coord.lon, h);
      this._forecastCache[key] = { data: rows, fetchedAt: now };
      return rows;
    } catch (e) {
      console.warn('[WeatherStore] forecast fetch failed for', loc, ':', e.message);
      return null;
    }
  },

  // Pure URL builders: one place that knows the Open-Meteo query shape.
  buildForecastUrl(lat, lon, horizon) {
    const params = new URLSearchParams({
      latitude:  lat,
      longitude: lon,
      daily: [
        'temperature_2m_max',
        'temperature_2m_min',
        'temperature_2m_mean',
        'precipitation_sum',
        'relative_humidity_2m_mean'
      ].join(','),
      forecast_days: horizon,
      timezone: this._TZ
    });
    return `${this._FORECAST_API}?${params}`;
  },

  buildCurrentUrl(lat, lon) {
    const params = new URLSearchParams({
      latitude:  lat,
      longitude: lon,
      current: [
        'temperature_2m',
        'relative_humidity_2m',
        'precipitation',
        'wind_speed_10m',
        'weather_code'
      ].join(','),
      timezone: this._TZ
    });
    return `${this._FORECAST_API}?${params}`;
  },

  async _fetchForecastFromAPI(lat, lon, horizon) {
    const url = this.buildForecastUrl(lat, lon, horizon);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let res;
    try {
      res = await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
    if (!res.ok) throw new Error(`Open-Meteo forecast HTTP ${res.status}`);
    const json = await res.json();
    return this._parseForecastDaily(json);
  },

  _parseForecastDaily(json) {
    const d = json && json.daily;
    if (!d || !Array.isArray(d.time)) return [];
    return d.time.map((date, i) => ({
      date,
      temp_max:     d.temperature_2m_max?.[i]        ?? null,
      temp_min:     d.temperature_2m_min?.[i]        ?? null,
      temp_avg:     d.temperature_2m_mean?.[i]       ?? null,
      rainfall_mm:  d.precipitation_sum?.[i]         ?? null,
      humidity_pct: d.relative_humidity_2m_mean?.[i] ?? null,
      isForecast:   true
    }));
  },

  // ── Current conditions (Open-Meteo `current`), 12 h cache ──────

  _parseCurrent(json) {
    const c = json && json.current;
    if (!c || typeof c.time !== 'string') return null;
    return {
      time:         c.time,
      temp:         c.temperature_2m     ?? null,
      humidity_pct: c.relative_humidity_2m ?? null,
      rainfall_mm:  c.precipitation      ?? null,
      wind_kmh:     c.wind_speed_10m     ?? null,
      weather_code: c.weather_code       ?? null
    };
  },

  // One request per valley at a time: concurrent callers share the promise.
  syncCurrent(valley) {
    const loc = valley || 'VDG';
    const cached = this._currentCache[loc];
    if (cached && (Date.now() - cached.fetchedAt) < this._FORECAST_TTL_MS) return Promise.resolve(cached.data);
    if (this._currentInflight[loc]) return this._currentInflight[loc];
    const p = this._fetchCurrent(loc).finally(() => { delete this._currentInflight[loc]; });
    this._currentInflight[loc] = p;
    return p;
  },

  async _fetchCurrent(loc) {
    const now = Date.now();
    const coord = (CONFIG.valleyCoordinates || {})[loc];
    if (!coord) return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(this.buildCurrentUrl(coord.lat, coord.lon), { signal: controller.signal });
      if (!res.ok) throw new Error(`Open-Meteo current HTTP ${res.status}`);
      const data = this._parseCurrent(await res.json());
      if (!data) return null;
      this._currentCache[loc] = { data, fetchedAt: now };
      return data;
    } catch (e) {
      console.warn('[WeatherStore] current fetch failed for', loc, ':', e.message);
      return null;
    } finally {
      clearTimeout(timeout);
    }
  },

  // Pure: the text of the current-conditions line, with the observation time.
  formatCurrentLine(loc, c) {
    const f = (v, u) => (v === null || v === undefined) ? '-' : `${Math.round(v * 10) / 10} ${u}`;
    const hm = /T(\d{2}:\d{2})/.exec(c.time || '');
    const when = hm ? `a las ${hm[1]}` : 'ahora';
    return `${loc}, ${when}: ${f(c.temp, '°C')} · Humedad ${f(c.humidity_pct, '%')} · Viento ${f(c.wind_kmh, 'km/h')} · Lluvia ${f(c.rainfall_mm, 'mm')}`;
  },

  // Fills #weather-current for the valley selected in `getLoc()`. Shared by the
  // first render (app.js renderView) and every control change (events.js).
  // A reply for a valley that is no longer selected is dropped.
  renderCurrent(getLoc) {
    const el = typeof document !== 'undefined' ? document.getElementById('weather-current') : null;
    if (!el) return Promise.resolve();
    const loc = getLoc() || 'VDG';
    return this.syncCurrent(loc).then(c => {
      if ((getLoc() || 'VDG') !== loc) return;
      if (!c) { el.hidden = true; return; }
      el.textContent = this.formatCurrentLine(loc, c);
      el.hidden = false;
    });
  },

  getCurrent(valley) {
    return this._currentCache[valley || 'VDG']?.data || null;
  },

  getForecast(valley, horizon) {
    const loc = valley || 'VDG';
    const h = horizon === 16 ? 16 : 7;
    return this._forecastCache[`${loc}_${h}`]?.data || null;
  },

  clearForecastCache() { this._forecastCache = {}; this._currentCache = {}; },

  // Forecast is only meaningful when the visible range extends to/past today
  // AND we're not in a purely-historical mode (30d is today-backward).
  forecastEligible(timeframe, rangeEnd) {
    if (timeframe === '30d') return false;
    if (!rangeEnd) return false;
    const today = this.todayLocal();
    return rangeEnd >= today;
  },

  // Filter forecast rows to those with date strictly after lastObservedDate,
  // up to min(rangeEnd, forecast horizon end). Never overlap observed data.
  forecastWithinRange(forecastRows, lastObservedDate, rangeEnd) {
    if (!Array.isArray(forecastRows)) return [];
    const today = this.todayLocal();
    const minDate = lastObservedDate && lastObservedDate >= today ? lastObservedDate : today;
    return forecastRows.filter(r => r.date > minDate && r.date <= rangeEnd);
  },

  // ── Accessors ──────────────────────────────────────────────────

  getRange(startDate, endDate, location) {
    const loc = location || 'VDG';
    return this.data.filter(d => {
      const dloc = d.location || 'VDG';
      return dloc === loc && d.date >= startDate && d.date <= endDate;
    });
  },

  getByDate(dateStr, appellation) {
    const iso = this._toISO(dateStr);
    if (!iso || !this._byDate[iso]) return null;
    const valley = CONFIG.getWeatherValley(appellation);
    return this._byDate[iso][valley] || this._byDate[iso]['VDG'] || null;
  },

  getTempForDate(dateStr, appellation) {
    const w = this.getByDate(dateStr, appellation);
    return w ? w.temp_avg : null;
  },

  getCumulativeRainfall(dateStr, vintageYear, appellation) {
    const iso = this._toISO(dateStr);
    if (!iso) return null;
    const year   = vintageYear || parseInt(iso.substring(0, 4));
    const valley = CONFIG.getWeatherValley(appellation);
    const start  = `${year}-07-01`;
    let total    = 0;
    let totalDays = 0;
    let missingDays = 0;
    for (const d of this._seasonDays(start, iso)) {
      totalDays++;
      const dayData = this._byDate[d];
      const row = dayData ? (dayData[valley] || dayData['VDG']) : null;
      if (row && row.rainfall_mm !== null && row.rainfall_mm >= 0) total += row.rainfall_mm;
      else missingDays++;
    }
    // Same coverage guard as GDD: a partial sum would silently under-report.
    return this._coverageOk(totalDays, missingDays) ? total : null;
  },

  // Every ISO day from start to end, both included, stepped in UTC. A local
  // setDate walk shifts an hour when daylight saving ends in Tijuana and
  // drops the last day of the range (hq-wvacv).
  _seasonDays(start, end) {
    const days = [];
    const endMs = Date.parse(`${end}T00:00:00Z`);
    for (let t = Date.parse(`${start}T00:00:00Z`); t <= endMs; t += 86400000) {
      days.push(new Date(t).toISOString().slice(0, 10));
    }
    return days;
  },

  // Cumulative aggregates need nearly every day: null beyond 3 missing days or 10%.
  _coverageOk(totalDays, missingDays) {
    return totalDays > 0 && missingDays <= 3 && missingDays / totalDays <= 0.1;
  },

  getCumulativeGDD(dateStr, appellation) {
    const iso = this._toISO(dateStr);
    if (!iso) return null;
    const valley = CONFIG.getWeatherValley(appellation);
    const cacheKey = `${iso}_${valley}`;
    if (this._gddCache[cacheKey] !== undefined) return this._gddCache[cacheKey];
    const year = parseInt(iso.substring(0, 4));
    const start = `${year}-07-01`;
    let total = 0;
    let totalDays = 0;
    let missingDays = 0;
    for (const d of this._seasonDays(start, iso)) {
      totalDays++;
      const dayData = this._byDate[d];
      const row = dayData ? (dayData[valley] || dayData['VDG']) : null;
      if (row && row.temp_avg !== null) {
        total += Math.max(0, row.temp_avg - 10);
      } else {
        missingDays++;
      }
    }
    // Return null if too many days missing (>3 or >10% of range)
    const result = this._coverageOk(totalDays, missingDays)
      ? Math.round(total * 10) / 10 : null;
    this._gddCache[cacheKey] = result;
    return result;
  },

  dayOfSeason(dateStr) {
    const iso = this._toISO(dateStr);
    if (!iso) return null;
    const parts = iso.split('-');
    const d = Date.UTC(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
    const jul1 = Date.UTC(parseInt(parts[0]), 6, 1);
    return Math.floor((d - jul1) / 86400000) + 1;
  },

  // ── Aggregation ──────────────────────────────────────────────────

  aggregate(rows, mode) {
    if (!mode || mode === 'day') return rows;
    const groups = {};
    for (const r of rows) {
      const key = mode === 'week' ? this._isoWeek(r.date) : r.date.substring(0, 7);
      if (!groups[key]) groups[key] = [];
      groups[key].push(r);
    }
    return Object.entries(groups)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, grp]) => {
        const avg = (f) => {
          const v = grp.map(r => r[f]).filter(x => x !== null && x !== undefined);
          return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
        };
        const sum = (f) => {
          const v = grp.map(r => r[f]).filter(x => x !== null && x !== undefined);
          return v.length ? v.reduce((a, b) => a + b, 0) : null;
        };
        const mid = grp[Math.floor(grp.length / 2)];
        return {
          date: mid.date,
          location: grp[0].location,
          temp_max: avg('temp_max'),
          temp_min: avg('temp_min'),
          temp_avg: avg('temp_avg'),
          rainfall_mm: sum('rainfall_mm'),
          humidity_pct: avg('humidity_pct'),
          uv_index: avg('uv_index'),
          wind_speed: avg('wind_speed'),
          _gddContribution: grp.reduce((acc, r) =>
            acc + (r.temp_avg !== null ? Math.max(0, r.temp_avg - 10) : 0), 0),
          _periodLabel: mode === 'week'
            ? `Sem ${this._isoWeek(mid.date).split('-W')[1]}`
            : this._monthName(parseInt(mid.date.split('-')[1])),
          _dayCount: grp.length
        };
      });
  },

  _isoWeek(dateStr) {
    const d = new Date(dateStr + 'T12:00:00Z');
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  },

  _monthName(month) {
    return ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'][month - 1] || '';
  },

  // ── Date range helpers ─────────────────────────────────────────

  getDateRange(vintage, timeframe, customRange) {
    const today = this.todayLocal();
    switch (timeframe) {
      case 'year':
        return { start: `${vintage}-01-01`, end: `${vintage}-12-31` <= today ? `${vintage}-12-31` : today };
      case '30d': {
        const d = new Date(); d.setDate(d.getDate() - 29);
        return { start: d.toLocaleDateString('en-CA', { timeZone: VINEYARD_TZ }), end: today };
      }
      case 'custom':
        return (customRange && customRange.start && customRange.end)
          ? customRange
          : { start: `${vintage}-07-01`, end: `${vintage}-10-31` <= today ? `${vintage}-10-31` : today };
      default:
        return { start: `${vintage}-07-01`, end: `${vintage}-10-31` <= today ? `${vintage}-10-31` : today };
    }
  },

  // Natural (un-capped) end-of-timeframe for forecast filtering. getDateRange's
  // `end` is capped at today for the current vintage because no future observations
  // exist; but forecast rows ARE future-dated, so passing the capped end to
  // forecastWithinRange would always return empty. Charts that overlay forecasts
  // use this helper for the filter bound instead. 30d is intentionally null -
  // forecastEligible already rejects '30d'. (#7 fix)
  getForecastRangeEnd(vintage, timeframe, customRange) {
    switch (timeframe) {
      case 'year':   return `${vintage}-12-31`;
      case '30d':    return null;
      case 'custom': return (customRange && customRange.end) ? customRange.end : null;
      default:       return `${vintage}-10-31`;
    }
  },

  dayInRange(dateStr, rangeStart) {
    const dp = dateStr.split('-').map(Number);
    const sp = rangeStart.split('-').map(Number);
    const d = Date.UTC(dp[0], dp[1] - 1, dp[2]);
    const s = Date.UTC(sp[0], sp[1] - 1, sp[2]);
    return Math.floor((d - s) / 86400000) + 1;
  },

  _xAxisTitle(timeframe) {
    switch (timeframe) {
      case 'year': return 'Día del año (1 = 1 Ene)';
      case '30d': return 'Últimos 30 días';
      case 'custom': return 'Día desde inicio del rango';
      default: return 'Día de temporada (1 = 1 Jul)';
    }
  },

  getVintagesFromData() {
    const years = new Set(DataStore.berryData.map(d => d.vintage).filter(Boolean));
    return [...years].map(Number).sort((a, b) => a - b);
  },

  _toISO(dateStr) {
    if (!dateStr) return null;
    const s = String(dateStr).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const p = s.split('/');
    if (p.length === 3) {
      const [m, d, y] = p.map(Number);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1900) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }
    return null;
  }
};
