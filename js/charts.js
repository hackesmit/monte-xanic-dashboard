// ── Chart Rendering ──
import Chart from 'chart.js/auto';
import { jsPDF } from 'jspdf';
import { weightedMean } from './aggregations.js';
import { CONFIG } from './config.js';
import { DataStore } from './dataLoader.js';
import { Filters } from './filters.js';
import { WeatherStore } from './weather.js';
import { App } from './app.js';
import { linearFit, trendEndpoints, formatFit } from './trend.js';
import { hasEnvero, sinEnveroRows, sinEnveroColumn, sinEnveroAxis, fechaMuestra } from './sinEnvero.js';

// Motion-token-aligned global Chart.js defaults. Mirrors CSS --motion-slow
// (320ms) + an easing close to --ease-entrance. Set once at module load so
// every chart inherits without per-instance overrides. The legend-toggle
// path at line ~147 still sets its own 400ms easeOutQuart for that
// specific interaction.
Chart.defaults.animation.duration = 320;
Chart.defaults.animation.easing = 'easeOutQuart';

// Shared jitter helper: offsets x by sample_seq + deterministic lot hash so
// overlapping same-day points fan out without obscuring each other.
const JITTER_SEQ_STEP = 0.15;   // days added per extra sampleSeq
const JITTER_HASH_MOD = 41;     // prime modulo → even spread across lots
const JITTER_HASH_HALF = 20;    // centers the hash bucket around 0 ((MOD-1)/2)
const JITTER_HASH_SCALE = 0.01; // 0.01 × ±20 → ±0.2 day max lot offset
function _applyDaysJitter(x, d) {
  if (d.sampleSeq > 1) x += (d.sampleSeq - 1) * JITTER_SEQ_STEP;
  const lot = d.lotCode || d.sampleId;
  if (lot) {
    let hash = 0;
    for (let c = 0; c < lot.length; c++) hash = ((hash << 5) - hash + lot.charCodeAt(c)) | 0;
    x += ((((hash % JITTER_HASH_MOD) + JITTER_HASH_MOD) % JITTER_HASH_MOD) - JITTER_HASH_HALF) * JITTER_HASH_SCALE;
  }
  return x;
}

export const Charts = {
  instances: {},
  showLines: false,
  hiddenSeries: new Set(),

  // Identify the last (most recent) data point per lot code (only for lots with 2+ points)
  // Returns a Map of lotCode → maxDaysPostCrush (not sampleId, to avoid flagging all lot points)
  _identifyLastPoints(data) {
    const lotCounts = {};
    const lastByLot = {};
    data.forEach(d => {
      const lot = d.lotCode || d.sampleId;
      if (!lot || d.daysPostCrush === null || d.daysPostCrush === undefined) return;
      lotCounts[lot] = (lotCounts[lot] || 0) + 1;
      if (lastByLot[lot] === undefined || d.daysPostCrush > lastByLot[lot]) {
        lastByLot[lot] = d.daysPostCrush;
      }
    });
    const result = {};
    for (const [lot, maxDpc] of Object.entries(lastByLot)) {
      if ((lotCounts[lot] || 0) >= 2) result[lot] = maxDpc;
    }
    return result;
  },

  // Unit of a prediction mini-chart axis. tANT is ppm (ppm ME) everywhere
  // else in the dashboard; these charts said mg/L (hq-wvacv).
  _predUnit(axis) {
    return axis === 'brix' ? '°Bx' : axis === 'ant' ? 'ppm' : '';
  },

  // Tooltip date of a prediction chart point. t0 is the first sample's day at
  // UTC midnight, so the day is read in UTC; the browser zone printed the day
  // before in Tijuana (hq-wvacv).
  _predFecha(t0, xDays, opts) {
    return new Date(t0 + xDays * 86_400_000)
      .toLocaleDateString('es-MX', { ...opts, timeZone: 'UTC' });
  },

  // Harvest timeline x tick: day 1 is 1 Jul of the vintage. The axis runs past
  // 30 Nov (harvest days cap at 150, plus 10 of padding), so the month list
  // covers December too (hq-wvacv).
  _harvestDayLabel(vintage, day) {
    const meses = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
    const d = new Date(Date.UTC(vintage, 6, 1));
    d.setUTCDate(d.getUTCDate() + day - 1);
    return `${d.getUTCDate()} ${meses[d.getUTCMonth()]}`;
  },

  _getThemeColor(varName) {
    return getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  },

  _parseColorToRGB(cssColor) {
    // Parse hex (#RRGGBB) or rgb(r,g,b) to [r, g, b]
    if (!cssColor) return null;
    const hexMatch = cssColor.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
    if (hexMatch) return [parseInt(hexMatch[1], 16), parseInt(hexMatch[2], 16), parseInt(hexMatch[3], 16)];
    const rgbMatch = cssColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (rgbMatch) return [parseInt(rgbMatch[1]), parseInt(rgbMatch[2]), parseInt(rgbMatch[3])];
    return null;
  },

  _getPdfThemeColors() {
    return {
      bg:    this._parseColorToRGB(this._getThemeColor('--card'))   || [22, 22, 22],
      title: this._parseColorToRGB(this._getThemeColor('--white'))  || [255, 255, 255],
      text:  this._parseColorToRGB(this._getThemeColor('--text'))   || [216, 208, 196],
      muted: this._parseColorToRGB(this._getThemeColor('--muted'))  || [136, 136, 136],
      gold:  this._parseColorToRGB(this._getThemeColor('--gold'))   || [196, 160, 96],
    };
  },

  _drawPdfLegend(pdf, items, startX, y, maxX, textRGB) {
    let lx = startX;
    pdf.setFontSize(7);
    items.forEach(item => {
      const textW = pdf.getTextWidth(item.label);
      const itemW = 4 + textW + 6;
      if (lx + itemW > maxX) { lx = startX; }
      let r = 128, g = 128, b = 128;
      const rgbMatch = item.color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (rgbMatch) {
        r = parseInt(rgbMatch[1]); g = parseInt(rgbMatch[2]); b = parseInt(rgbMatch[3]);
      } else {
        const hex = item.color.replace(/[^0-9a-f]/gi, '').slice(0, 6);
        if (hex.length >= 6) { r = parseInt(hex.slice(0,2),16); g = parseInt(hex.slice(2,4),16); b = parseInt(hex.slice(4,6),16); }
      }
      pdf.setFillColor(r, g, b);
      pdf.circle(lx + 1.5, y + 1.5, 1.5, 'F');
      pdf.setTextColor(...textRGB);
      pdf.text(item.label, lx + 4, y + 2.5);
      lx += itemW;
    });
  },

  destroy(id) {
    if (this.instances[id]) {
      this.instances[id].destroy();
      delete this.instances[id];
    }
  },

  // Safe Chart.js instantiation - one broken chart won't cascade-fail the view
  _createChart(canvasId, canvas, config) {
    try {
      this.instances[canvasId] = new Chart(canvas, config);
    } catch (err) {
      console.error(`[Charts] Error creating ${canvasId}:`, err);
      this._drawNoData(canvas, 'Error al renderizar gráfico');
    }
  },

  destroyAll() {
    Object.keys(this.instances).forEach(id => this.destroy(id));
  },

  // Remove orphaned chart instances whose canvas no longer exists in DOM
  _pruneOrphans() {
    for (const id of Object.keys(this.instances)) {
      if (!document.getElementById(id)) {
        this.instances[id].destroy();
        delete this.instances[id];
      }
    }
  },

  // Update theme colors on all existing charts in-place (no destroy/recreate)
  _applyThemeToCharts() {
    const gridColor = CONFIG.chartDefaults.gridColor;
    const tickColor = CONFIG.chartDefaults.tickColor;
    const titleColor = this._getThemeColor('--muted') || '#8A8A8A';
    const tipBg = this._getThemeColor('--card2') || '#1C1C1C';
    const tipTitle = this._getThemeColor('--gold-lt') || '#DDB96E';
    const tipBody = this._getThemeColor('--text') || '#D8D0C4';

    Object.values(this.instances).forEach(chart => {
      const scales = chart.options.scales || {};
      Object.values(scales).forEach(scale => {
        if (scale.grid) scale.grid.color = gridColor;
        if (scale.ticks) scale.ticks.color = tickColor;
        if (scale.title) scale.title.color = titleColor;
      });
      const tip = chart.options.plugins?.tooltip;
      if (tip) {
        tip.backgroundColor = tipBg;
        tip.titleColor = tipTitle;
        tip.bodyColor = tipBody;
      }
      chart.options.animation = { duration: 400, easing: 'easeOutQuart' };
      chart.update();
    });
  },

  axisOpts(xLabel, yLabel) {
    const mob = window.innerWidth <= CONFIG.mobileBreakpoint;
    const tickSize = mob ? 7 : 9;
    const titleSize = mob ? 8 : 9;
    const maxTicks = mob ? 6 : undefined;
    const titleColor = this._getThemeColor('--muted') || '#8A8A8A';
    return {
      x: {
        title: { display: !!xLabel, text: xLabel, color: titleColor, font: { size: titleSize, family: 'Sackers Gothic Medium' } },
        ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: tickSize, family: 'Sackers Gothic Medium' }, maxTicksLimit: maxTicks },
        grid: { color: CONFIG.chartDefaults.gridColor }
      },
      y: {
        title: { display: !!yLabel, text: yLabel, color: titleColor, font: { size: titleSize, family: 'Sackers Gothic Medium' } },
        ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: tickSize, family: 'Sackers Gothic Medium' }, maxTicksLimit: maxTicks },
        grid: { color: CONFIG.chartDefaults.gridColor }
      }
    };
  },

  _mobileRadius() { return window.innerWidth <= CONFIG.mobileBreakpoint ? 3 : CONFIG.chartDefaults.pointRadius; },

  // Build tooltip that always shows Sample Id
  tooltipConfig() {
    return {
      callbacks: {
        title: (items) => {
          if (!items.length) return '';
          if (items.length && items[0].raw && items[0].raw.sampleId) {
            return items[0].raw.sampleId;
          }
          return items[0]?.dataset?.label || '';
        },
        label: (ctx) => {
          const r = ctx.raw;
          const lines = [];
          if (r.sampleId) lines.push(`Lote: ${r.sampleId}`);
          if (r.variety) lines.push(`Varietal: ${r.variety}`);
          if (r.appellation) lines.push(`Origen: ${r.appellation}`);
          lines.push(`${ctx.dataset.label || 'Y'}: ${typeof r.y === 'number' ? r.y.toFixed(2) : r.y}`);
          if (r._sinEnvero) {
            lines.push('Sin fecha de envero');
            if (r.sampleDate) lines.push(`Fecha: ${r.sampleDate}`);
          } else if (r.x !== undefined) {
            lines.push(`X: ${typeof r.x === 'number' ? r.x.toFixed(1) : r.x}`);
          }
          if (r._isLastPoint) lines.push('★ Punto final');
          return lines;
        }
      },
      backgroundColor: this._getThemeColor('--card2') || '#1C1C1C',
      borderColor: 'rgba(196,160,96,0.5)',
      borderWidth: 1,
      titleColor: this._getThemeColor('--gold-lt') || '#DDB96E',
      bodyColor: this._getThemeColor('--text') || '#D8D0C4',
      titleFont: { family: 'Sackers Gothic Medium', weight: '400', size: 11 },
      bodyFont: { family: 'Sackers Gothic Medium', weight: '300', size: 10 },
      padding: 10,
      displayColors: true
    };
  },

  // Group data by a field and return datasets
  groupScatterData(data, xField, yField, groupField) {
    // Pre-compute last points - only for lots with 2+ measurements
    const lastPointMap = this._identifyLastPoints(data);

    const groups = {};
    data.forEach(d => {
      let x = d[xField];
      const y = d[yField];
      const g = d[groupField] || 'Unknown';
      if (x === null || y === null || x === undefined || y === undefined) return;
      if (typeof x !== 'number' || typeof y !== 'number') return;
      if (xField === 'daysPostCrush') {
        x = _applyDaysJitter(x, d);
      }
      if (!groups[g]) groups[g] = [];
      const lot = d.lotCode || d.sampleId;
      const dpc = d.daysPostCrush || 0;
      const isLast = lastPointMap[lot] !== undefined && dpc === lastPointMap[lot];
      groups[g].push({
        x, y,
        sampleId: d.sampleId,
        lotCode: d.lotCode,
        variety: d.variety,
        appellation: d.appellation,
        vintage: d.vintage,
        _isLastPoint: isLast
      });
    });
    return groups;
  },

  // Create a scatter/line chart
  createScatter(canvasId, data, xField, yField, xLabel, yLabel) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    if (!data.length) { this._drawNoData(canvas, 'No hay datos para los filtros seleccionados'); return; }

    const lotsSelected = Filters.state.lots && Filters.state.lots.size > 0;
    const colorBy = Filters.state.colorBy;
    const groupField = lotsSelected ? 'sampleId' : (colorBy === 'origin' ? 'appellation' : 'variety');
    const resolveColor = lotsSelected
      ? (n) => CONFIG.varietyColors[data.find(d => d.sampleId === n)?.variety] || CONFIG._hashColor(n)
      : (colorBy === 'origin'
        ? (n) => CONFIG.resolveOriginColor(n)
        : (n) => CONFIG.varietyColors[n] || CONFIG._hashColor(n));
    const groups = this.groupScatterData(data, xField, yField, groupField);

    const datasets = Object.entries(groups).map(([name, pts]) => {
      const color = resolveColor(name);
      const sorted = [...pts].sort((a, b) => a.x - b.x);
      // Per-point styling: only the true last point per lot (with 2+ measurements) gets golden border
      const r = this._mobileRadius();
      const radii = sorted.map(p => p._isLastPoint ? r + 2 : r);
      const bgColors = sorted.map(p => p._isLastPoint ? color : color + '99');
      const bdColors = sorted.map(p => p._isLastPoint ? '#DDB96E' : color);
      const bdWidths = sorted.map(p => p._isLastPoint ? 3 : 0.5);
      return {
        label: name,
        data: sorted,
        borderColor: color,
        backgroundColor: bgColors,
        pointBackgroundColor: bgColors,
        pointBorderColor: bdColors,
        pointRadius: radii,
        pointHoverRadius: CONFIG.chartDefaults.pointHoverRadius,
        pointBorderWidth: bdWidths,
        borderWidth: this.showLines ? CONFIG.chartDefaults.borderWidth : 0,
        showLine: this.showLines,
        tension: CONFIG.chartDefaults.tension,
        fill: false,
        hidden: this.hiddenSeries.has(name)
      };
    });

    // A lot with no envero date has no days-post-envero x. Its readings stand
    // in a "Sin envero" column left of the timeline instead of vanishing
    // (xd-ayv); see js/sinEnvero.js.
    const scales = this.axisOpts(xLabel, yLabel);
    if (xField === 'daysPostCrush') {
      const sinEnvero = this._sinEnveroDatasets(data, yField, groupField, resolveColor,
        Object.values(groups).flat().map(p => p.x));
      if (sinEnvero) {
        datasets.push(...sinEnvero.datasets);
        scales.x = sinEnveroAxis(scales.x, sinEnvero.column);
      }
    }

    const legendColor = this._getThemeColor('--text') || '#D8D0C4';
    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            position: 'bottom',
            labels: {
              color: legendColor,
              font: { size: 10, family: 'Sackers Gothic Medium' },
              boxWidth: 10, padding: 6,
              usePointStyle: true, pointStyle: 'circle',
              // A group's "Sin envero" dataset shares its label and its
              // visibility; one legend entry toggles both. A group whose every
              // reading lacks an envero keeps its own entry.
              filter: (item, chartData) => {
                const ds = chartData.datasets[item.datasetIndex];
                return !ds?._sinEnvero || !chartData.datasets.some(o => !o._sinEnvero && o.label === ds.label);
              }
            },
            onClick: (e, legendItem) => { this.toggleSeries(legendItem.text); }
          },
          tooltip: this.tooltipConfig()
        },
        scales,
      },
      plugins: []
    });
  },

  // Datasets for the readings of lots without an envero date, placed in the
  // "Sin envero" column of a días-post-envero chart. `datedXs` are the x values
  // already plotted, which decide where the column sits. Returns null when no
  // reading lacks an envero, so a chart without such lots is unchanged.
  _sinEnveroDatasets(data, yField, groupField, resolveColor, datedXs) {
    const rows = sinEnveroRows(data, yField);
    if (!rows.length) return null;
    const column = sinEnveroColumn(datedXs);
    const groups = {};
    rows.forEach(d => {
      const g = d[groupField] || 'Unknown';
      if (!groups[g]) groups[g] = [];
      groups[g].push({
        x: _applyDaysJitter(column.x, d),
        y: d[yField],
        sampleId: d.sampleId,
        lotCode: d.lotCode,
        variety: d.variety,
        appellation: d.appellation,
        vintage: d.vintage,
        sampleDate: fechaMuestra(d),
        _sinEnvero: true
      });
    });
    const r = this._mobileRadius();
    const datasets = Object.entries(groups).map(([name, pts]) => {
      const color = resolveColor(name);
      return {
        label: name,
        data: pts,
        borderColor: color,
        backgroundColor: color + '99',
        pointBackgroundColor: color + '99',
        pointBorderColor: color,
        pointStyle: 'rectRot',
        pointRadius: r + 1,
        pointHoverRadius: CONFIG.chartDefaults.pointHoverRadius,
        pointBorderWidth: 1,
        borderWidth: 0,
        showLine: false,
        fill: false,
        hidden: this.hiddenSeries.has(name),
        _sinEnvero: true
      };
    });
    return { datasets, column };
  },

  // Create a pure scatter chart (no lines, e.g. Brix vs pH)
  createPureScatter(canvasId, data, xField, yField, xLabel, yLabel) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    if (!data.length) { this._drawNoData(canvas, 'No hay datos para los filtros seleccionados'); return; }

    const lotsSelected = Filters.state.lots && Filters.state.lots.size > 0;
    const colorBy = Filters.state.colorBy;
    const groupField = lotsSelected ? 'sampleId' : (colorBy === 'origin' ? 'appellation' : 'variety');
    const resolveColor = lotsSelected
      ? (n) => CONFIG.varietyColors[data.find(d => d.sampleId === n)?.variety] || CONFIG._hashColor(n)
      : (colorBy === 'origin'
        ? (n) => CONFIG.resolveOriginColor(n)
        : (n) => CONFIG.varietyColors[n] || CONFIG._hashColor(n));
    const groups = this.groupScatterData(data, xField, yField, groupField);

    const datasets = Object.entries(groups).map(([name, pts]) => {
      const color = resolveColor(name);
      return {
        label: name,
        data: pts,
        backgroundColor: color + 'AA',
        pointBackgroundColor: color + 'CC',
        pointBorderColor: color,
        pointRadius: this._mobileRadius() + 1,
        pointHoverRadius: CONFIG.chartDefaults.pointHoverRadius,
        borderWidth: 0,
        showLine: false,
        hidden: this.hiddenSeries.has(name)
      };
    });

    const legendColor = this._getThemeColor('--text') || '#D8D0C4';
    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            position: 'bottom',
            labels: {
              color: legendColor,
              font: { size: 10, family: 'Sackers Gothic Medium' },
              boxWidth: 10, padding: 6,
              usePointStyle: true, pointStyle: 'circle'
            },
            onClick: (e, legendItem) => { this.toggleSeries(legendItem.text); }
          },
          tooltip: this.tooltipConfig()
        },
        scales: this.axisOpts(xLabel, yLabel),
      }
    });
  },

  // Create horizontal bar chart (varietal comparison)
  createBarChart(canvasId, data, valueField, label) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    if (!data.length) { this._drawNoData(canvas, 'No hay datos para los filtros seleccionados'); return; }

    const byVar = {};
    data.forEach(d => {
      const v = d.variety;
      const val = d[valueField];
      if (v && typeof val === 'number' && !isNaN(val)) {
        if (!byVar[v]) byVar[v] = [];
        byVar[v].push(d);   // ← row, not val (Wave 1 #1 weighted means)
      }
    });

    const wmean = rows => weightedMean(rows, valueField) ?? 0;
    const labels = Object.keys(byVar).sort((a, b) => wmean(byVar[b]) - wmean(byVar[a]));
    const displayLabels = labels.map(v => `${v} (n=${byVar[v].length})`);
    const values = labels.map(v => parseFloat(wmean(byVar[v]).toFixed(2)));
    const bgColors = labels.map(v => (CONFIG.varietyColors[v] || '#888') + '66');
    const bdColors = labels.map(v => CONFIG.varietyColors[v] || '#888');

    this._createChart(canvasId, canvas, {
      type: 'bar',
      data: {
        labels: displayLabels,
        datasets: [{
          label,
          data: values,
          backgroundColor: bgColors,
          borderColor: bdColors,
          borderWidth: 1
        }]
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#1C1C1C',
            borderColor: 'rgba(196,160,96,0.5)',
            borderWidth: 1,
            titleColor: '#DDB96E',
            bodyColor: '#D8D0C4',
            callbacks: {
              label: (ctx) => {
                const variety = labels[ctx.dataIndex];
                const n = byVar[variety] ? byVar[variety].length : 0;
                return `${label}: ${ctx.parsed.x} (n=${n})`;
              }
            }
          }
        },
        scales: {
          x: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          },
          y: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: 'transparent' }
          }
        },
      }
    });
  },

  // Create horizontal bar chart grouped by origin
  createOriginBarChart(canvasId, data, valueField, label) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    if (!data.length) { this._drawNoData(canvas, 'No hay datos para los filtros seleccionados'); return; }

    const byOrigin = {};
    data.forEach(d => {
      const o = d.appellation;
      const val = d[valueField];
      if (o && typeof val === 'number' && !isNaN(val)) {
        if (!byOrigin[o]) byOrigin[o] = [];
        byOrigin[o].push(d);   // ← row, not val (Wave 1 #1 weighted means)
      }
    });

    const wmean = rows => weightedMean(rows, valueField) ?? 0;
    const origins = Object.keys(byOrigin).sort((a, b) => wmean(byOrigin[b]) - wmean(byOrigin[a]));
    const values = origins.map(o => parseFloat(wmean(byOrigin[o]).toFixed(2)));
    const shortLabels = origins.map(o => Filters.shortenOrigin(o));
    const bgColors = origins.map(o => CONFIG.resolveOriginColor(o) + '66');
    const bdColors = origins.map(o => CONFIG.resolveOriginColor(o));

    this._createChart(canvasId, canvas, {
      type: 'bar',
      data: {
        labels: shortLabels,
        datasets: [{
          label,
          data: values,
          backgroundColor: bgColors,
          borderColor: bdColors,
          borderWidth: 1
        }]
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#1C1C1C',
            borderColor: 'rgba(196,160,96,0.5)',
            borderWidth: 1,
            titleColor: '#DDB96E',
            bodyColor: '#D8D0C4',
            callbacks: {
              title: (items) => origins[items[0].dataIndex] || items[0].label,
              label: (ctx) => `${label}: ${ctx.parsed.x}`
            }
          }
        },
        scales: {
          x: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          },
          y: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: 'transparent' }
          }
        },
      }
    });
  },

  // Create horizontal bar chart (origin sample count, sorted descending)
  createOriginCountBar(canvasId, data) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    if (!data.length) { this._drawNoData(canvas, 'No hay datos para los filtros seleccionados'); return; }

    const counts = {};
    data.forEach(d => {
      if (d.appellation) {
        counts[d.appellation] = (counts[d.appellation] || 0) + 1;
      }
    });

    const origins = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
    const values = origins.map(o => counts[o]);
    const shortLabels = origins.map(o => Filters.shortenOrigin(o));
    const bgColors = origins.map(o => CONFIG.resolveOriginColor(o) + '66');
    const bdColors = origins.map(o => CONFIG.resolveOriginColor(o));

    this._createChart(canvasId, canvas, {
      type: 'bar',
      data: {
        labels: shortLabels,
        datasets: [{
          label: 'Muestras',
          data: values,
          backgroundColor: bgColors,
          borderColor: bdColors,
          borderWidth: 1
        }]
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#1C1C1C',
            borderColor: 'rgba(196,160,96,0.5)',
            borderWidth: 1,
            titleColor: '#DDB96E',
            bodyColor: '#D8D0C4',
            callbacks: {
              title: (items) => origins[items[0].dataIndex] || items[0].label,
              label: (ctx) => `Muestras: ${ctx.parsed.x}`
            }
          }
        },
        scales: {
          x: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' }, stepSize: 1 },
            grid: { color: CONFIG.chartDefaults.gridColor }
          },
          y: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: 'transparent' }
          }
        },
      }
    });
  },

  // Vintage comparison chart: overlay N vintages for same plots
  // Harvested tonnage per vintage: one bar per year, stacked by variety.
  // agg is the result of tonnageByVintage (aggregations.js).
  createVintageTonnage(canvasId, agg) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    if (!agg || !agg.years.length) {
      this._drawNoData(canvas, 'Sin toneladas registradas para los filtros actuales');
      return;
    }
    const labels = agg.years.map(String);
    const datasets = agg.varieties.map(v => {
      const color = CONFIG.varietyColors[v] || '#888888';
      return {
        label: v,
        data: agg.years.map(y => agg.byYear[y].byVariety[v] || 0),
        backgroundColor: color + 'CC',
        borderColor: color,
        borderWidth: 1,
        stack: 'tons'
      };
    });
    const fmt = (t) => t.toLocaleString('es-MX', { maximumFractionDigits: 1 });
    const tooltip = this.tooltipConfig();
    tooltip.mode = 'index';
    tooltip.intersect = false;
    tooltip.filter = (item) => item.parsed.y > 0;
    tooltip.callbacks = {
      title: (items) => items.length ? `Vendimia ${items[0].label}` : '',
      label: (ctx) => `${ctx.dataset.label}: ${fmt(ctx.parsed.y)} t`,
      footer: (items) => {
        if (!items.length) return '';
        const y = agg.byYear[agg.years[items[0].dataIndex]];
        return `Total: ${fmt(y.total)} t (${y.lots} lotes)`;
      }
    };
    this._createChart(canvasId, canvas, {
      type: 'bar',
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true, position: 'bottom',
            labels: { color: CONFIG.chartDefaults.tickColor, boxWidth: 10, font: { size: 9, family: 'Sackers Gothic Medium' } }
          },
          tooltip
        },
        scales: {
          x: {
            stacked: true,
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 10, family: 'Sackers Gothic Medium' } },
            grid: { display: false }
          },
          y: {
            stacked: true,
            beginAtZero: true,
            title: { display: true, text: 'Toneladas', color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9 } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          }
        }
      }
    });
  },

  createVintageComparison(canvasId, data, yField, yLabel) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    // Group ALL data by vintage for scatter + trend
    const byVintage = {};
    data.forEach(d => {
      const v = d.vintage;
      let x = d.daysPostCrush;
      const y = d[yField];
      if (!v || x === null || y === null || typeof x !== 'number' || typeof y !== 'number') return;
      x = _applyDaysJitter(x, d);
      if (!byVintage[v]) byVintage[v] = [];
      byVintage[v].push({ x, y, sampleId: d.sampleId, lotCode: d.lotCode, variety: d.variety, appellation: d.appellation, vintage: v });
    });

    const vintages = Object.keys(byVintage).map(Number).sort();
    if (!vintages.length) {
      this._drawNoData(canvas, 'No hay datos comparables entre vendimias');
      return;
    }

    const datasets = [];

    // Scatter datasets per vintage (individual samples)
    vintages.forEach(v => {
      const color = this._vintageColor(v);
      const pts = byVintage[v].sort((a, b) => a.x - b.x);
      datasets.push({
        label: String(v),
        data: pts,
        borderColor: color,
        backgroundColor: color + '66',
        pointRadius: this._mobileRadius(),
        pointHoverRadius: CONFIG.chartDefaults.pointHoverRadius,
        borderWidth: 0,
        showLine: false,
        fill: false
      });
    });

    // Trend lines per vintage (binned moving average, 5-day bins)
    if (vintages.length >= 2) {
      vintages.forEach(v => {
        const pts = byVintage[v];
        if (pts.length < 4) return;
        const binSize = 5;
        const bins = {};
        pts.forEach(p => {
          const bin = Math.round(p.x / binSize) * binSize;
          if (!bins[bin]) bins[bin] = [];
          bins[bin].push(p.y);
        });
        const trendPts = Object.keys(bins).map(Number).sort((a, b) => a - b)
          .filter(bin => bins[bin].length >= 2)
          .map(bin => ({ x: bin, y: parseFloat((bins[bin].reduce((a, b) => a + b, 0) / bins[bin].length).toFixed(2)) }));
        if (trendPts.length < 2) return;

        const color = this._vintageColor(v);
        datasets.push({
          label: `${v} tendencia`,
          data: trendPts,
          borderColor: color,
          backgroundColor: 'transparent',
          pointRadius: 0,
          borderWidth: 2.5,
          borderDash: [6, 3],
          showLine: true,
          tension: 0.4,
          fill: false
        });
      });
    }

    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            position: 'top',
            labels: {
              color: CONFIG.chartDefaults.tickColor,
              font: { size: 9, family: 'Sackers Gothic Medium' },
              boxWidth: 10,
              padding: 8,
              filter: (item) => !item.text.includes('tendencia')
            }
          },
          tooltip: this.tooltipConfig()
        },
        scales: this.axisOpts('Días Post-Envero', yLabel),
      }
    });
  },

  // Vintage encoded in a bodega code's 2-digit prefix ('25CAVDG-1' → 2025);
  // null when the code has no numeric prefix.
  _wineCodeVintage(code) {
    const m = /^(\d{2})/.exec(String(code || ''));
    return m ? 2000 + Number(m[1]) : null;
  },

  // Extraction comparison: berry tANT vs wine tANT
  // Shared helper: build berry↔wine extraction pairs from berryToWine mapping
  _buildExtractionPairs(berryData, wineData) {
    const pairs = [];
    const mapping = CONFIG.berryToWine;
    // Key berries by (lotCode, vintage): pairing a wine with another
    // vintage's berry sample corrupts the extraction %.
    const berryByLot = {};
    berryData.forEach(d => {
      if (!d.sampleId || d.tANT === null || typeof d.tANT !== 'number') return;
      const key = `${d.lotCode}||${d.vintage}`;
      if (!berryByLot[key] || (d.daysPostCrush || 0) > (berryByLot[key].daysPostCrush || 0)) {
        berryByLot[key] = d;
      }
    });
    const wineByCodigo = {};
    wineData.forEach(d => {
      if (!d.codigoBodega || d.antoWX === null || typeof d.antoWX !== 'number') return;
      const prev = wineByCodigo[d.codigoBodega];
      if (!prev || d.antoWX > prev.antoWX) {
        wineByCodigo[d.codigoBodega] = d;
      }
    });
    Object.entries(mapping).forEach(([berryLot, wineLots]) => {
      wineLots.forEach(wl => {
        const berry = berryByLot[`${berryLot}||${this._wineCodeVintage(wl)}`];
        if (!berry || berry.tANT <= 0) return;
        const wine = wineByCodigo[wl];
        if (wine) {
          const pct = (wine.antoWX / berry.tANT) * 100;
          pairs.push({
            berryLot, wineLot: wl,
            berryTANT: berry.tANT, wineTANT: wine.antoWX,
            variety: berry.variety, appellation: berry.appellation,
            pct: parseFloat(pct.toFixed(1))
          });
        }
      });
    });
    return pairs;
  },

  createExtractionChart(canvasId, berryData, wineData) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    const pairs = this._buildExtractionPairs(berryData, wineData);

    if (pairs.length === 0) {
      this._drawNoData(canvas, 'Cargue ambos archivos para ver la comparación');
      return;
    }

    const labels = pairs.map(p => p.berryLot);
    const berryVals = pairs.map(p => p.berryTANT);
    const wineVals = pairs.map(p => p.wineTANT);

    this._createChart(canvasId, canvas, {
      type: 'bar',
      data: {
        labels,
        datasets: [
          {
            label: 'tANT Baya (ppm)',
            data: berryVals,
            backgroundColor: 'rgba(196,160,96,0.5)',
            borderColor: '#C4A060',
            borderWidth: 1
          },
          {
            label: 'tANT Vino (ppm)',
            data: wineVals,
            backgroundColor: 'rgba(220,20,60,0.5)',
            borderColor: '#DC143C',
            borderWidth: 1
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            labels: {
              color: CONFIG.chartDefaults.tickColor,
              font: { size: 9, family: 'Sackers Gothic Medium' }
            }
          },
          tooltip: {
            backgroundColor: '#1C1C1C',
            borderColor: 'rgba(196,160,96,0.5)',
            borderWidth: 1,
            titleColor: '#DDB96E',
            bodyColor: '#D8D0C4',
            callbacks: {
              afterBody: (items) => {
                const idx = items[0]?.dataIndex;
                if (idx !== undefined && pairs[idx]?.pct) {
                  return [`Extracción: ${pairs[idx].pct}%`];
                }
                return [];
              }
            }
          }
        },
        scales: {
          x: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 8, family: 'Sackers Gothic Medium' }, maxRotation: 45 },
            grid: { color: 'transparent' }
          },
          y: {
            title: { display: true, text: 'tANT (ppm)', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          }
        },
      }
    });
  },

  // Extraction percentage horizontal bar - color-coded by quality band
  createExtractionPctChart(canvasId, berryData, wineData) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    const pairs = this._buildExtractionPairs(berryData, wineData);

    if (pairs.length === 0) {
      this._drawNoData(canvas, 'Cargue ambos archivos para ver la extracción');
      return;
    }

    // Sort descending by extraction %
    pairs.sort((a, b) => b.pct - a.pct);
    const labels = pairs.map(p => p.berryLot);
    const values = pairs.map(p => p.pct);
    const bgColors = pairs.map(p => {
      if (p.pct > 50) return 'rgba(76,175,80,0.6)';
      if (p.pct >= 30) return 'rgba(196,160,96,0.6)';
      return 'rgba(220,53,69,0.6)';
    });
    const bdColors = pairs.map(p => {
      if (p.pct > 50) return '#4CAF50';
      if (p.pct >= 30) return '#C4A060';
      return '#DC3545';
    });

    this._createChart(canvasId, canvas, {
      type: 'bar',
      data: {
        labels,
        datasets: [{
          label: 'Extracción %',
          data: values,
          backgroundColor: bgColors,
          borderColor: bdColors,
          borderWidth: 1
        }]
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#1C1C1C',
            borderColor: 'rgba(196,160,96,0.5)',
            borderWidth: 1,
            titleColor: '#DDB96E',
            bodyColor: '#D8D0C4',
            callbacks: {
              title: (items) => {
                const p = pairs[items[0].dataIndex];
                return p ? p.berryLot : '';
              },
              label: (ctx) => {
                const p = pairs[ctx.dataIndex];
                if (!p) return '';
                return [
                  `Varietal: ${p.variety}`,
                  `Origen: ${p.appellation || '-'}`,
                  `tANT Baya: ${p.berryTANT} ppm`,
                  `tANT Vino: ${p.wineTANT} ppm`,
                  `Extracción: ${p.pct}%`
                ];
              }
            }
          }
        },
        scales: {
          x: {
            title: { display: true, text: 'Extracción (%)', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor },
            min: 0
          },
          y: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 8, family: 'Sackers Gothic Medium' } },
            grid: { color: 'transparent' }
          }
        },
      }
    });
  },

  // Wine phenolics grouped bar: avg tANT, fANT, pTAN, IPT by variety
  createWinePhenolicsChart(canvasId, wineData) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    if (!wineData.length) { this._drawNoData(canvas, 'No hay datos para los filtros seleccionados'); return; }

    const compounds = [
      { key: 'antoWX', label: 'tANT', color: '#C4A060' },
      { key: 'freeANT', label: 'fANT', color: '#9B59B6' },
      { key: 'pTAN', label: 'pTAN', color: '#E07060' },
      { key: 'iptSpica', label: 'IPT', color: '#60A8C0' }
    ];

    // Group by variety - keep rows array for weighted means (Wave 1 #1) plus
    // per-compound numeric arrays for the populated-key filter below.
    const byVar = {};
    wineData.forEach(d => {
      const v = d.variety || d.variedad;
      if (!v) return;
      if (!byVar[v]) byVar[v] = { rows: [], antoWX: [], freeANT: [], pTAN: [], iptSpica: [] };
      byVar[v].rows.push(d);
      compounds.forEach(c => {
        const val = d[c.key];
        if (typeof val === 'number' && !isNaN(val)) byVar[v][c.key].push(val);
      });
    });

    const wmean = (rows, key) => weightedMean(rows, key) ?? 0;
    // Sort varieties by total phenolic magnitude (tANT avg descending)
    const varieties = Object.keys(byVar)
      .filter(v => compounds.some(c => byVar[v][c.key].length > 0))
      .sort((a, b) => wmean(byVar[b].rows, 'antoWX') - wmean(byVar[a].rows, 'antoWX'));

    if (!varieties.length) { this._drawNoData(canvas, 'No hay datos fenólicos disponibles'); return; }

    const datasets = compounds.map(c => ({
      label: c.label,
      data: varieties.map(v => parseFloat(wmean(byVar[v].rows, c.key).toFixed(1))),
      backgroundColor: c.color + '88',
      borderColor: c.color,
      borderWidth: 1
    }));

    this._createChart(canvasId, canvas, {
      type: 'bar',
      data: { labels: varieties, datasets },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            labels: {
              color: CONFIG.chartDefaults.tickColor,
              font: { size: 9, family: 'Sackers Gothic Medium' },
              boxWidth: 10,
              padding: 10
            }
          },
          tooltip: {
            backgroundColor: '#1C1C1C',
            borderColor: 'rgba(196,160,96,0.5)',
            borderWidth: 1,
            titleColor: '#DDB96E',
            bodyColor: '#D8D0C4',
            callbacks: {
              label: (ctx) => `${ctx.dataset.label}: ${ctx.parsed.x}`
            }
          }
        },
        scales: {
          x: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          },
          y: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: 'transparent' }
          }
        },
      }
    });
  },

  // Toggle line/scatter mode
  toggleLines() {
    this.showLines = !this.showLines;
    document.querySelectorAll('.line-toggle').forEach(btn => {
      btn.classList.toggle('active', this.showLines);
    });
    App.refresh();
  },

  // Toggle a series visibility via legend click
  toggleSeries(seriesName) {
    if (this.hiddenSeries.has(seriesName)) {
      this.hiddenSeries.delete(seriesName);
    } else {
      this.hiddenSeries.add(seriesName);
    }
    App.refresh();
  },

  // Update legend bar
  updateLegend(data) {
    const container = document.getElementById('legend-bar');
    if (!container) return;
    const items = Filters.getLegendItems(data);
    const mob = window.innerWidth <= CONFIG.mobileBreakpoint;

    // On mobile, sort by data count (most data first) and limit visible items
    let sorted = items;
    if (mob) {
      const counts = {};
      const field = Filters.state.colorBy === 'origin' ? 'appellation' : 'variety';
      data.forEach(d => { const k = d[field]; if (k) counts[k] = (counts[k] || 0) + 1; });
      sorted = [...items].sort((a, b) => (counts[b.label] || 0) - (counts[a.label] || 0));
    }
    const maxVisible = mob ? 5 : Infinity;
    const visible = sorted.slice(0, maxVisible);
    const hidden = sorted.slice(maxVisible);

    let html = visible.map(item => {
      const dimmed = this.hiddenSeries.has(item.label) ? ' dimmed' : '';
      // Full HTML escape: legend labels come from DB-derived variety/lot strings
      const attrSafe = String(item.label)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
      return `<div class="legend-item${dimmed}" role="button" tabindex="0" data-series="${attrSafe}" title="${attrSafe}">
        <div class="legend-dot" style="background:${item.color.replace(/[";]/g, '')}"></div>
        <span>${attrSafe}</span>
      </div>`;
    }).join('');

    if (hidden.length > 0) {
      html += `<div class="legend-item legend-expand" role="button" tabindex="0" data-action="legend-expand" style="cursor:pointer;color:var(--muted);font-style:italic">
        <span>+ ${hidden.length} m\u00e1s</span>
      </div>`;
      html += hidden.map(item => {
        const dimmed = this.hiddenSeries.has(item.label) ? ' dimmed' : '';
        const attrSafe = String(item.label)
          .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
        return `<div class="legend-item legend-overflow${dimmed}" role="button" tabindex="0" data-series="${attrSafe}" title="${attrSafe}" style="display:none">
          <div class="legend-dot" style="background:${item.color.replace(/[";]/g, '')}"></div>
          <span>${attrSafe}</span>
        </div>`;
      }).join('');
    }
    container.innerHTML = html;
  },

  // ── Weather Charts ─────────────────────────────────────────────

  // Vintage colours shared across all weather charts
  _vintageColor(year) {
    const map = {
      2022: '#E06070',
      2023: '#9B59B6',
      2024: '#60A8C0',
      2025: '#C4A060',
      2026: '#7EC87A',
      2027: '#E0A050',
      2028: '#50C8B0',
      2029: '#C870C8'
    };
    return map[year] || '#888';
  },

  // Multi-valley temperature comparison: one line per valley for a single vintage
  createValleyTempChart(canvasId, vintage, aggregation) {
    if (!WeatherStore) return;
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    if (!vintage) { this._drawNoData(canvas, 'Seleccione una vendimia para comparar valles'); return; }

    const agg = aggregation || 'day';
    const valleyColors = { VDG: '#C4A060', VON: '#60A8C0', SV: '#7EC87A' };
    const valleyNames = { VDG: 'Valle de Guadalupe', VON: 'Valle de Ojos Negros', SV: 'San Vicente' };
    const showForecast = !!Filters.state.weatherShowForecast;
    const horizon = Filters.state.weatherForecastHorizon || 7;
    const seasonEnd = `${vintage}-10-31`;
    const eligible = showForecast && WeatherStore.forecastEligible('season', seasonEnd);
    const datasets = [];

    for (const valley of ['VDG', 'VON', 'SV']) {
      const rawRows = WeatherStore.getRange(`${vintage}-07-01`, seasonEnd, valley);
      if (!rawRows.length) continue;
      const rows = WeatherStore.aggregate(rawRows, agg);
      const color = valleyColors[valley];
      const pts = rows
        .filter(r => r.temp_avg !== null)
        .map(r => ({ x: WeatherStore.dayOfSeason(r.date), y: r.temp_avg }));
      if (!pts.length) continue;
      datasets.push({
        label: valleyNames[valley],
        data: pts,
        borderColor: color,
        backgroundColor: 'transparent',
        pointRadius: 0,
        pointHoverRadius: 5,
        borderWidth: 2,
        showLine: true,
        tension: 0.3,
        fill: false
      });

      if (eligible) {
        const forecastRows = WeatherStore.getForecast(valley, horizon);
        if (forecastRows) {
          const lastObs = rawRows[rawRows.length - 1]?.date || null;
          const fRows = WeatherStore.forecastWithinRange(forecastRows, lastObs, seasonEnd);
          const fPts = fRows
            .filter(r => r.temp_avg !== null)
            .map(r => ({ x: WeatherStore.dayOfSeason(r.date), y: r.temp_avg }));
          if (fPts.length) {
            // Prepend last observed point so dashed line connects
            if (pts.length) fPts.unshift(pts[pts.length - 1]);
            datasets.push({
              label: `${valleyNames[valley]} · pronóstico`,
              data: fPts,
              borderColor: color,
              backgroundColor: 'transparent',
              borderDash: [6, 4],
              pointRadius: 0,
              pointHoverRadius: 5,
              borderWidth: 2,
              showLine: true,
              tension: 0.3,
              fill: false
            });
          }
        }
      }
    }

    if (!datasets.length) {
      this._drawNoData(canvas, 'Sin datos de temperatura para comparar valles');
      return;
    }

    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            labels: { color: CONFIG.chartDefaults.tickColor, font: { size: 10, family: 'Sackers Gothic Medium' }, boxWidth: 14, padding: 12 }
          },
          tooltip: {
            backgroundColor: '#1C1C1C', borderColor: 'rgba(196,160,96,0.5)', borderWidth: 1,
            titleColor: '#DDB96E', bodyColor: '#D8D0C4',
            callbacks: {
              title: (items) => `Día ${items[0].raw.x} - ${items[0].dataset.label}`,
              label: (ctx) => `Temp: ${ctx.raw.y?.toFixed(1)}°C`
            }
          }
        },
        scales: {
          x: {
            title: { display: true, text: 'Día de temporada (1 = 1 Jul)', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          },
          y: {
            title: { display: true, text: 'Temperatura media (°C)', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          }
        },
      }
    });
  },

  // Temperature time series: daily mean °C, all vintages overlaid
  createWeatherTimeSeries(canvasId, vintages, location, aggregation, timeframe, customRange) {
    if (!WeatherStore) return;
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    const loc = location || 'VDG';
    const agg = aggregation || 'day';
    const tf = timeframe || 'season';
    const showForecast = !!Filters.state.weatherShowForecast;
    const horizon = Filters.state.weatherForecastHorizon || 7;
    const forecastRows = showForecast ? WeatherStore.getForecast(loc, horizon) : null;
    const datasets = [];

    // rangeEnd caps at today for the current vintage; forecastEnd is the natural
    // (un-capped) end-of-timeframe so future-dated forecast rows survive the filter.
    const addSeries = (label, color, rawRows, rangeStart, rangeEnd, forecastEnd) => {
      const rows = WeatherStore.aggregate(rawRows, agg);
      const pts = rows.filter(r => r.temp_avg !== null)
        .map(r => ({ x: WeatherStore.dayInRange(r.date, rangeStart), y: r.temp_avg }));
      if (pts.length) datasets.push({
        label, data: pts, borderColor: color, backgroundColor: 'transparent',
        pointRadius: agg === 'day' ? 1.5 : 4, pointHoverRadius: 5,
        borderWidth: 1.5, showLine: true, tension: 0.3, fill: false
      });
      const fEnd = forecastEnd || rangeEnd;
      if (forecastRows && WeatherStore.forecastEligible(tf, fEnd)) {
        const lastObs = rawRows.length ? rawRows[rawRows.length - 1].date : null;
        const fRows = WeatherStore.forecastWithinRange(forecastRows, lastObs, fEnd);
        if (fRows.length) {
          const fPts = fRows.filter(r => r.temp_avg !== null)
            .map(r => ({ x: WeatherStore.dayInRange(r.date, rangeStart), y: r.temp_avg }));
          if (fPts.length) datasets.push({
            label: `${label} · pronóstico`,
            data: fPts, borderColor: color, backgroundColor: 'transparent',
            borderDash: [6, 4], pointRadius: agg === 'day' ? 2 : 4, pointHoverRadius: 5,
            pointStyle: 'triangle', borderWidth: 1.5, showLine: true, tension: 0.3, fill: false
          });
        }
      }
    };

    if (tf === '30d' || tf === 'custom') {
      const { start, end } = WeatherStore.getDateRange(null, tf, customRange);
      const fEnd = WeatherStore.getForecastRangeEnd(null, tf, customRange);
      addSeries(tf === '30d' ? 'Reciente' : 'Personalizado', '#C4A060', WeatherStore.getRange(start, end, loc), start, end, fEnd);
    } else {
      for (const year of vintages) {
        const { start, end } = WeatherStore.getDateRange(year, tf, customRange);
        const fEnd = WeatherStore.getForecastRangeEnd(year, tf, customRange);
        addSeries(String(year), this._vintageColor(year), WeatherStore.getRange(start, end, loc), start, end, fEnd);
      }
    }

    if (!datasets.length) {
      this._drawNoData(canvas, 'Sin datos de temperatura disponibles');
      return;
    }

    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            labels: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' }, boxWidth: 12, padding: 10 }
          },
          tooltip: {
            backgroundColor: '#1C1C1C', borderColor: 'rgba(196,160,96,0.5)', borderWidth: 1,
            titleColor: '#DDB96E', bodyColor: '#D8D0C4',
            callbacks: {
              title: (items) => `Día ${items[0].raw.x} - ${items[0].dataset.label}`,
              label: (ctx)   => `Temp: ${ctx.raw.y?.toFixed(1)}°C`
            }
          }
        },
        scales: {
          x: {
            title: { display: true, text: WeatherStore._xAxisTitle(tf), color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid:  { color: CONFIG.chartDefaults.gridColor }
          },
          y: {
            title: { display: true, text: 'Temperatura media (°C)', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid:  { color: CONFIG.chartDefaults.gridColor }
          }
        },
      }
    });
  },

  // Rainfall scatter: each rainy day as a dot (x = day-of-season, y = mm)
  createRainfallChart(canvasId, vintages, location, aggregation, timeframe, customRange) {
    if (!WeatherStore) return;
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    const loc = location || 'VDG';
    const agg = aggregation || 'day';
    const tf = timeframe || 'season';
    const showForecast = !!Filters.state.weatherShowForecast;
    const horizon = Filters.state.weatherForecastHorizon || 7;
    const forecastRows = showForecast ? WeatherStore.getForecast(loc, horizon) : null;
    const datasets = [];

    // rangeEnd caps at today for the current vintage; forecastEnd is the natural
    // (un-capped) end-of-timeframe so future-dated forecast rows survive the filter.
    const addSeries = (label, color, rawRows, rangeStart, rangeEnd, forecastEnd) => {
      const rows = WeatherStore.aggregate(rawRows, agg);
      const pts = rows
        .filter(r => r.rainfall_mm !== null && r.rainfall_mm > 0)
        .map(r => ({ x: WeatherStore.dayInRange(r.date, rangeStart), y: r.rainfall_mm }));
      if (pts.length) datasets.push({
        label, data: pts, backgroundColor: color + 'BB', borderColor: color,
        pointRadius: agg === 'day' ? 5 : 8, pointHoverRadius: agg === 'day' ? 8 : 11,
        showLine: false
      });
      const fEnd = forecastEnd || rangeEnd;
      if (forecastRows && WeatherStore.forecastEligible(tf, fEnd)) {
        const lastObs = rawRows.length ? rawRows[rawRows.length - 1].date : null;
        const fRows = WeatherStore.forecastWithinRange(forecastRows, lastObs, fEnd);
        const fPts = fRows
          .filter(r => r.rainfall_mm !== null && r.rainfall_mm > 0)
          .map(r => ({ x: WeatherStore.dayInRange(r.date, rangeStart), y: r.rainfall_mm }));
        if (fPts.length) datasets.push({
          label: `${label} · pronóstico`,
          data: fPts, backgroundColor: color + '55', borderColor: color,
          borderDash: [4, 3], borderWidth: 1.5,
          pointRadius: agg === 'day' ? 5 : 8, pointHoverRadius: agg === 'day' ? 8 : 11,
          pointStyle: 'triangle', showLine: false
        });
      }
    };

    if (tf === '30d' || tf === 'custom') {
      const { start, end } = WeatherStore.getDateRange(null, tf, customRange);
      const fEnd = WeatherStore.getForecastRangeEnd(null, tf, customRange);
      addSeries(tf === '30d' ? 'Reciente' : 'Personalizado', '#C4A060', WeatherStore.getRange(start, end, loc), start, end, fEnd);
    } else {
      for (const year of vintages) {
        const { start, end } = WeatherStore.getDateRange(year, tf, customRange);
        const fEnd = WeatherStore.getForecastRangeEnd(year, tf, customRange);
        addSeries(String(year), this._vintageColor(year), WeatherStore.getRange(start, end, loc), start, end, fEnd);
      }
    }

    if (!datasets.length) {
      this._drawNoData(canvas, 'Sin eventos de lluvia registrados');
      return;
    }

    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            labels: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' }, boxWidth: 12, padding: 10 }
          },
          tooltip: {
            backgroundColor: '#1C1C1C', borderColor: 'rgba(196,160,96,0.5)', borderWidth: 1,
            titleColor: '#DDB96E', bodyColor: '#D8D0C4',
            callbacks: {
              title: (items) => `Día ${items[0].raw.x} - ${items[0].dataset.label}`,
              label: (ctx)   => `Lluvia: ${ctx.raw.y?.toFixed(1)} mm`
            }
          }
        },
        scales: {
          x: {
            title: { display: true, text: WeatherStore._xAxisTitle(tf), color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid:  { color: CONFIG.chartDefaults.gridColor }
          },
          y: {
            title: { display: true, text: 'Precipitación (mm)', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid:  { color: CONFIG.chartDefaults.gridColor }
          }
        },
      }
    });
  },

  // GDD cumulative chart: accumulated growing degree days from Jul 1, per vintage
  createGDDChart(canvasId, vintages, location, aggregation) {
    if (!WeatherStore) return;
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    const loc = location || 'VDG';
    const agg = aggregation || 'day';
    const showForecast = !!Filters.state.weatherShowForecast;
    const horizon = Filters.state.weatherForecastHorizon || 7;
    const forecastRows = showForecast ? WeatherStore.getForecast(loc, horizon) : null;
    const datasets = [];

    for (const year of vintages) {
      const start = `${year}-07-01`;
      const today = WeatherStore.todayLocal();
      const seasonEnd = `${year}-10-31`;
      const end = seasonEnd <= today ? seasonEnd : today;
      if (start > today) continue;

      const rawRows = WeatherStore.getRange(start, end, loc);
      if (!rawRows.length) continue;
      const rows = WeatherStore.aggregate(rawRows, agg);

      // Build cumulative GDD series (observed)
      let cumGDD = 0;
      const pts = [];
      const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
      for (const r of sorted) {
        const contrib = r._gddContribution !== undefined
          ? r._gddContribution
          : (r.temp_avg !== null ? Math.max(0, r.temp_avg - 10) : null);
        if (contrib === null) continue;
        cumGDD += contrib;
        const day = WeatherStore.dayOfSeason(r.date);
        if (day !== null && day >= 1) {
          pts.push({ x: day, y: Math.round(cumGDD * 10) / 10 });
        }
      }
      if (!pts.length) continue;

      const color = this._vintageColor(year);
      datasets.push({
        label: String(year),
        data: pts,
        borderColor: color,
        backgroundColor: 'transparent',
        pointRadius: 0,
        pointHoverRadius: 5,
        borderWidth: 2,
        showLine: true,
        tension: 0.3,
        fill: false
      });

      // Forecast continuation: extend cumulative GDD from last observed day
      // up to min(season end, forecast horizon). Only for current-year vintage.
      if (forecastRows && WeatherStore.forecastEligible('season', seasonEnd)) {
        const lastObsDate = rawRows[rawRows.length - 1]?.date || null;
        const fRows = WeatherStore.forecastWithinRange(forecastRows, lastObsDate, seasonEnd);
        if (fRows.length) {
          let fCum = cumGDD;
          const fPts = [];
          for (const r of fRows) {
            if (r.temp_avg === null) continue;
            fCum += Math.max(0, r.temp_avg - 10);
            const day = WeatherStore.dayOfSeason(r.date);
            if (day !== null && day >= 1) fPts.push({ x: day, y: Math.round(fCum * 10) / 10 });
          }
          // Prepend the last observed point so the dashed line connects cleanly
          if (fPts.length && pts.length) fPts.unshift(pts[pts.length - 1]);
          if (fPts.length > 1) datasets.push({
            label: `${year} · pronóstico`,
            data: fPts,
            borderColor: color,
            backgroundColor: 'transparent',
            borderDash: [6, 4],
            pointRadius: 0,
            pointHoverRadius: 5,
            borderWidth: 2,
            showLine: true,
            tension: 0.3,
            fill: false
          });
        }
      }
    }

    if (!datasets.length) {
      this._drawNoData(canvas, 'Sin datos de temperatura para calcular GDD');
      return;
    }

    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            labels: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' }, boxWidth: 12, padding: 10 }
          },
          tooltip: {
            backgroundColor: '#1C1C1C', borderColor: 'rgba(196,160,96,0.5)', borderWidth: 1,
            titleColor: '#DDB96E', bodyColor: '#D8D0C4',
            callbacks: {
              title: (items) => `Día ${items[0].raw.x} temporada ${items[0].dataset.label}`,
              label: (ctx) => `GDD acum: ${ctx.raw.y?.toFixed(1)}°C`
            }
          }
        },
        scales: {
          x: {
            title: { display: true, text: 'Día de temporada (1 = 1 Jul)', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          },
          y: {
            title: { display: true, text: 'GDD acumulado (base 10°C)', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          }
        },
      }
    });
  },

  // Harvest calendar: horizontal floating bars per variety + weather overlay
  createHarvestCalendar(canvasId, berryData, wineData, vintage, location) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    if (!vintage) { this._drawNoData(canvas, 'Seleccione una vendimia para ver el calendario'); return; }

    // Extract harvest events from berry data with crushDate
    const events = [];
    berryData.forEach(d => {
      if (!d.crushDate || !d.variety) return;
      const v = Number(d.vintage);
      if (v !== Number(vintage)) return;
      const day = WeatherStore ? WeatherStore.dayOfSeason(d.crushDate) : null;
      if (!day || day < 1 || day > 150) return;
      // Carry _weight (Wave 1 #1) so downstream weighted means honor tons.
      events.push({ variety: d.variety, day, brix: d.brix, tANT: d.tANT, lotCode: d.lotCode, appellation: d.appellation, _weight: d._weight });
    });

    if (!events.length) { this._drawNoData(canvas, 'Sin fechas de cosecha para esta vendimia'); return; }

    // Group by variety → earliest/latest day, averages.
    // Keep row references (brixRows/tANTRows) so weighted means can use _weight.
    const byVar = {};
    events.forEach(e => {
      if (!byVar[e.variety]) byVar[e.variety] = { days: [], brixRows: [], tANTRows: [], lots: new Set() };
      byVar[e.variety].days.push(e.day);
      if (typeof e.brix === 'number') byVar[e.variety].brixRows.push(e);
      if (typeof e.tANT === 'number') byVar[e.variety].tANTRows.push(e);
      if (e.lotCode) byVar[e.variety].lots.add(e.lotCode);
    });

    const wmean = (rows, key) => weightedMean(rows, key);
    const varieties = Object.keys(byVar).sort((a, b) => Math.min(...byVar[a].days) - Math.min(...byVar[b].days));
    const harvestMeta = varieties.map(v => ({
      variety: v,
      start: Math.min(...byVar[v].days),
      end: Math.max(...byVar[v].days),
      avgBrix: wmean(byVar[v].brixRows, 'brix'),
      avgTANT: wmean(byVar[v].tANTRows, 'tANT'),
      lotCount: byVar[v].lots.size
    }));

    // Harvest bar dataset (floating bars)
    const harvestData = harvestMeta.map(h => [h.start, h.end]);
    const bgColors = varieties.map(v => (CONFIG.varietyColors[v] || '#888') + 'AA');
    const bdColors = varieties.map(v => CONFIG.varietyColors[v] || '#888');

    const datasets = [{
      label: 'Cosecha',
      data: harvestData,
      backgroundColor: bgColors,
      borderColor: bdColors,
      borderWidth: 1,
      borderSkipped: false,
      barPercentage: 0.7,
      yAxisID: 'y'
    }];

    // Weather overlay on secondary axis
    if (WeatherStore) {
      const weatherRows = WeatherStore.getRange(`${vintage}-07-01`, `${vintage}-10-31`, location);
      if (weatherRows.length) {
        // Temperature line
        const tempPts = weatherRows
          .filter(r => r.temp_avg !== null)
          .map(r => ({ x: WeatherStore.dayOfSeason(r.date), y: r.temp_avg }));
        if (tempPts.length) {
          datasets.push({
            type: 'line',
            label: 'Temp (°C)',
            data: tempPts,
            borderColor: 'rgba(96,168,192,0.5)',
            backgroundColor: 'transparent',
            pointRadius: 0,
            borderWidth: 1.5,
            tension: 0.3,
            yAxisID: 'y2',
            xAxisID: 'x',
            order: 1
          });
        }
        // Rainfall bars
        const rainPts = weatherRows
          .filter(r => r.rainfall_mm > 0)
          .map(r => ({ x: WeatherStore.dayOfSeason(r.date), y: r.rainfall_mm }));
        if (rainPts.length) {
          datasets.push({
            type: 'bar',
            label: 'Lluvia (mm)',
            data: rainPts,
            backgroundColor: 'rgba(96,168,192,0.15)',
            borderColor: 'rgba(96,168,192,0.3)',
            borderWidth: 1,
            barPercentage: 1.0,
            categoryPercentage: 1.0,
            yAxisID: 'y2',
            xAxisID: 'x',
            order: 2
          });
        }
      }
    }

    // Month label formatter for x-axis
    const dayToLabel = (day) => this._harvestDayLabel(vintage, day);

    this._createChart(canvasId, canvas, {
      type: 'bar',
      data: { labels: varieties, datasets },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            labels: {
              color: CONFIG.chartDefaults.tickColor,
              font: { size: 9, family: 'Sackers Gothic Medium' },
              boxWidth: 10, padding: 8,
              filter: (item) => item.text !== 'Cosecha'
            }
          },
          tooltip: {
            backgroundColor: '#1C1C1C',
            borderColor: 'rgba(196,160,96,0.5)',
            borderWidth: 1,
            titleColor: '#DDB96E',
            bodyColor: '#D8D0C4',
            callbacks: {
              title: (items) => {
                const idx = items[0].dataIndex;
                if (idx !== undefined && harvestMeta[idx]) return harvestMeta[idx].variety;
                return items[0].dataset.label || '';
              },
              label: (ctx) => {
                if (ctx.dataset.label === 'Cosecha') {
                  const h = harvestMeta[ctx.dataIndex];
                  if (!h) return '';
                  return [
                    `Día ${h.start} → ${h.end} (${h.end - h.start + 1} días)`,
                    `Lotes: ${h.lotCount}`,
                    h.avgBrix !== null ? `Brix promedio: ${h.avgBrix.toFixed(1)}` : '',
                    h.avgTANT !== null ? `tANT promedio: ${h.avgTANT.toFixed(0)} ppm` : ''
                  ].filter(Boolean);
                }
                if (ctx.dataset.label === 'Temp (°C)') return `Temp: ${ctx.raw.y?.toFixed(1)}°C (Día ${ctx.raw.x})`;
                if (ctx.dataset.label === 'Lluvia (mm)') return `Lluvia: ${ctx.raw.y?.toFixed(1)} mm (Día ${ctx.raw.x})`;
                return '';
              }
            }
          }
        },
        scales: {
          x: {
            type: 'linear',
            position: 'bottom',
            title: { display: true, text: 'Día de temporada (1 = 1 Jul)', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: {
              color: CONFIG.chartDefaults.tickColor,
              font: { size: 8, family: 'Sackers Gothic Medium' },
              callback: (val) => dayToLabel(val),
              stepSize: 15
            },
            grid: { color: CONFIG.chartDefaults.gridColor },
            min: Math.max(1, Math.min(...harvestMeta.map(h => h.start)) - 10),
            max: Math.max(...harvestMeta.map(h => h.end)) + 10
          },
          y: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: 'transparent' }
          },
          y2: {
            position: 'right',
            title: { display: true, text: '°C / mm', color: '#6B6B6B', font: { size: 8, family: 'Sackers Gothic Medium' } },
            ticks: { color: 'rgba(96,168,192,0.6)', font: { size: 8, family: 'Sackers Gothic Medium' } },
            grid: { display: false },
            beginAtZero: true
          }
        },
      }
    });
  },

  // Brix vs Temperature on sample date - scatter by variety/origin
  createTempCorrelation(canvasId, berryData) {
    if (!WeatherStore) return;
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    const colorBy   = Filters.state.colorBy;
    const groupField = colorBy === 'origin' ? 'appellation' : 'variety';
    const resolveColor = colorBy === 'origin'
      ? (n) => CONFIG.resolveOriginColor(n)
      : (n) => CONFIG.varietyColors[n] || CONFIG._hashColor(n);
    const groups    = {};

    berryData.forEach(d => {
      if (typeof d.brix !== 'number' || !d.sampleDate) return;
      const temp = WeatherStore.getTempForDate(d.sampleDate, d.appellation);
      if (temp === null) return;
      const g = d[groupField] || 'Unknown';
      if (!groups[g]) groups[g] = [];
      groups[g].push({ x: temp, y: d.brix, sampleId: d.sampleId, variety: d.variety, appellation: d.appellation });
    });

    const datasets = Object.entries(groups).map(([name, pts]) => {
      const color = resolveColor(name);
      return {
        label: name, data: pts,
        backgroundColor: color + 'AA', pointBorderColor: color,
        pointRadius: CONFIG.chartDefaults.pointRadius + 1, borderWidth: 0, showLine: false,
        hidden: this.hiddenSeries.has(name)
      };
    });

    if (!datasets.some(d => d.data.length)) {
      this._drawNoData(canvas, 'Sin datos de temperatura para correlación');
      return;
    }

    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: this.tooltipConfig() },
        scales: this.axisOpts('Temperatura media °C (día de muestreo)', 'Brix (°Bx)'),
      }
    });
  },

  // tANT vs Cumulative Rainfall since July 1 - scatter by variety/origin
  createRainCorrelation(canvasId, berryData) {
    if (!WeatherStore) return;
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    const colorBy   = Filters.state.colorBy;
    const groupField = colorBy === 'origin' ? 'appellation' : 'variety';
    const resolveColor = colorBy === 'origin'
      ? (n) => CONFIG.resolveOriginColor(n)
      : (n) => CONFIG.varietyColors[n] || CONFIG._hashColor(n);
    const groups    = {};

    berryData.forEach(d => {
      if (typeof d.tANT !== 'number' || !d.sampleDate) return;
      const rain = WeatherStore.getCumulativeRainfall(d.sampleDate, null, d.appellation);
      if (rain === null) return;
      const g = d[groupField] || 'Unknown';
      if (!groups[g]) groups[g] = [];
      groups[g].push({ x: rain, y: d.tANT, sampleId: d.sampleId, variety: d.variety, appellation: d.appellation });
    });

    const datasets = Object.entries(groups).map(([name, pts]) => {
      const color = resolveColor(name);
      return {
        label: name, data: pts,
        backgroundColor: color + 'AA', pointBorderColor: color,
        pointRadius: CONFIG.chartDefaults.pointRadius + 1, borderWidth: 0, showLine: false,
        hidden: this.hiddenSeries.has(name)
      };
    });

    if (!datasets.some(d => d.data.length)) {
      this._drawNoData(canvas, 'Sin datos de lluvia para correlación');
      return;
    }

    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: this.tooltipConfig() },
        scales: this.axisOpts('Lluvia acumulada desde 1 Jul (mm)', 'tANT (ppm ME)'),
      }
    });
  },

  _drawNoData(canvas, msg) {
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = this._getThemeColor('--muted') || '#6B6B6B';
    ctx.font = '11px "Sackers Gothic Medium"';
    ctx.textAlign = 'center';
    ctx.fillText(msg, canvas.width / 2, canvas.height / 2);
  },

  // Show a toast message for export status (reuses #offline-toast)
  _showExportToast(msg) {
    const toast = document.getElementById('offline-toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 6000);
  },

  // Show export format menu (PNG / PDF) anchored to button
  showExportMenu(canvasId, title, btn) {
    // Close any existing menu and its listener
    document.querySelectorAll('.chart-export-menu').forEach(m => m.remove());
    if (this._exportMenuHandler) {
      document.removeEventListener('click', this._exportMenuHandler);
      this._exportMenuHandler = null;
    }

    const menu = document.createElement('div');
    menu.className = 'chart-export-menu';
    menu.innerHTML =
      '<button data-fmt="png">PNG</button>' +
      '<button data-fmt="pdf">PDF</button>';
    menu.addEventListener('click', (e) => {
      const fmt = e.target.getAttribute('data-fmt');
      if (fmt === 'png') this.exportChart(canvasId, title);
      if (fmt === 'pdf') this.exportChartPDF(canvasId, title);
      menu.remove();
      if (this._exportMenuHandler) {
        document.removeEventListener('click', this._exportMenuHandler);
        this._exportMenuHandler = null;
      }
    });

    // Position relative to chart-card or explorer-slot (which have position: relative)
    const card = btn.closest('.chart-card') || btn.closest('.explorer-slot');
    if (card) {
      menu.style.top = (btn.offsetTop + btn.offsetHeight + 4) + 'px';
      menu.style.right = '12px';
      menu.style.position = 'absolute';
      card.appendChild(menu);
    } else {
      btn.appendChild(menu);
    }

    // Close on outside click (next tick to avoid immediate close)
    setTimeout(() => {
      this._exportMenuHandler = (e) => {
        if (!menu.contains(e.target) && e.target !== btn) {
          menu.remove();
          document.removeEventListener('click', this._exportMenuHandler);
          this._exportMenuHandler = null;
        }
      };
      document.addEventListener('click', this._exportMenuHandler);
    }, 0);
  },

  // Export a chart canvas as PNG with branded background and watermark
  // Read legend items directly from Chart.js instance (no DOM scraping)
  _getLegendItems(canvasId) {
    const chart = this.instances[canvasId];
    if (!chart || !chart.data || !chart.data.datasets) return [];
    return chart.data.datasets
      .filter((ds, i) => !chart.getDatasetMeta(i).hidden)
      // A group's own Explorador trend line is represented by its group.
      .filter(ds => !(ds._fit && ds._trendFor !== null))
      .map(ds => ({
        color: ds.borderColor || ds.backgroundColor || '#888',
        label: ds.label || ''
      }))
      .filter(item => item.label);
  },

  // Draw legend items onto a canvas context, returns total height used
  _drawLegend(ctx, items, x, y, maxW, opts) {
    if (!items.length) return 0;
    const fontSize = (opts && opts.fontSize) || 10;
    const dotR = (opts && opts.dotRadius) || 5;
    const gap = 16;
    const rowH = fontSize + 8;
    const labelColor = this._getThemeColor('--text') || '#D8D0C4';
    ctx.font = `${fontSize}px "Sackers Gothic Medium", sans-serif`;

    let cx = x;
    let cy = y;
    let rows = 1;
    items.forEach(item => {
      const textW = ctx.measureText(item.label).width;
      const itemW = dotR * 2 + 6 + textW + gap;
      if (cx + itemW > x + maxW && cx > x) {
        cx = x;
        cy += rowH;
        rows++;
      }
      // Dot
      ctx.beginPath();
      ctx.arc(cx + dotR, cy + dotR, dotR, 0, Math.PI * 2);
      ctx.fillStyle = item.color;
      ctx.fill();
      // Label
      ctx.fillStyle = labelColor;
      ctx.textAlign = 'left';
      ctx.fillText(item.label, cx + dotR * 2 + 6, cy + dotR + fontSize / 3);
      cx += itemW;
    });
    return rows * rowH;
  },

  exportChart(canvasId, title) {
    const chart = this.instances[canvasId];
    const srcCanvas = document.getElementById(canvasId);
    if (!srcCanvas || !chart) {
      this._showExportToast('✗ Gráfico no disponible para exportar');
      return;
    }

    const pad = 40;
    const titleH = 44;
    const watermarkH = 30;
    const w = srcCanvas.width;
    const h = srcCanvas.height;
    if (!w || !h) {
      this._showExportToast('✗ El gráfico no tiene contenido para exportar');
      return;
    }

    // Pre-measure legend to allocate canvas height
    const legendItems = this._getLegendItems(canvasId);
    // Estimate legend height: ~18px per row, ~200px per item width
    const legendRowH = 18;
    const itemsPerRow = Math.max(1, Math.floor((w) / 160));
    const legendRows = legendItems.length ? Math.ceil(legendItems.length / itemsPerRow) : 0;
    const legendH = legendRows ? legendRows * legendRowH + 16 : 0;

    const totalW = w + pad * 2;
    const totalH = h + titleH + watermarkH + legendH + pad;

    const tmp = document.createElement('canvas');
    tmp.width = totalW;
    tmp.height = totalH;
    const ctx = tmp.getContext('2d');

    // Theme-aware colors
    const bgColor = this._getThemeColor('--card') || '#161616';
    const titleColor = this._getThemeColor('--white') || '#FFFFFF';
    const borderGold = this._getThemeColor('--border-gold') || 'rgba(196,160,96,0.35)';

    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, totalW, totalH);

    // Title
    ctx.fillStyle = titleColor;
    ctx.font = '16px "Sackers Gothic Medium", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(title, pad, pad + 6);

    // Separator line
    ctx.strokeStyle = borderGold;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad, titleH + 4);
    ctx.lineTo(totalW - pad, titleH + 4);
    ctx.stroke();

    // Draw chart via Chart.js native toBase64Image
    let imgSrc;
    try {
      imgSrc = chart.toBase64Image('image/png', 1);
    } catch (err) {
      console.error('[Charts] Error generando imagen del gráfico:', err);
      this._showExportToast('✗ Error al generar imagen del gráfico');
      return;
    }

    const chartImg = new Image();
    chartImg.onerror = () => {
      console.error('[Charts] Error cargando imagen para exportar PNG');
      this._showExportToast('✗ Error al cargar imagen del gráfico');
    };
    chartImg.onload = () => {
      ctx.drawImage(chartImg, pad, titleH + 8, w, h);

      // Legend
      if (legendItems.length) {
        this._drawLegend(ctx, legendItems, pad, titleH + 8 + h + 10, w, { fontSize: 10, dotRadius: 5 });
      }

      // Watermark
      ctx.fillStyle = 'rgba(196,160,96,0.4)';
      ctx.font = '10px "Sackers Gothic Medium", sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText('Monte Xanic - Vendimia', totalW - pad, totalH - 12);

      // Trigger download
      const safeName = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '');
      const link = document.createElement('a');
      link.download = `monte-xanic-${safeName}.png`;
      link.href = tmp.toDataURL('image/png');
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    };
    chartImg.src = imgSrc;
  },

  exportChartPDF(canvasId, title) {
    const chart = this.instances[canvasId];
    const srcCanvas = document.getElementById(canvasId);
    if (!srcCanvas || !chart) {
      this._showExportToast('✗ Gráfico no disponible para exportar como PDF');
      return;
    }

    try {
      const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
      const pw = pdf.internal.pageSize.getWidth();
      const ph = pdf.internal.pageSize.getHeight();

      // Theme-aware colors
      const pdfColors = this._getPdfThemeColors();

      pdf.setFillColor(...pdfColors.bg);
      pdf.rect(0, 0, pw, ph, 'F');

      // Title
      pdf.setTextColor(...pdfColors.title);
      pdf.setFontSize(14);
      pdf.text(title, 15, 18);

      // Gold separator
      pdf.setDrawColor(...pdfColors.gold);
      pdf.setLineWidth(0.3);
      pdf.line(15, 22, pw - 15, 22);

      // Chart image - preserve aspect ratio, shrink to leave room for legend
      const legendItems = this._getLegendItems(canvasId);
      const legendMM = legendItems.length ? 12 : 0;
      const imgData = chart.toBase64Image('image/png', 1);
      const maxW = pw - 30;
      const maxH = ph - 50 - legendMM;
      const srcRatio = srcCanvas.width / srcCanvas.height;
      let chartW = maxW;
      let chartH = chartW / srcRatio;
      if (chartH > maxH) { chartH = maxH; chartW = chartH * srcRatio; }
      const chartX = 15 + (maxW - chartW) / 2;
      pdf.addImage(imgData, 'PNG', chartX, 26, chartW, chartH);

      // Legend below chart
      if (legendItems.length) {
        this._drawPdfLegend(pdf, legendItems, 15, 26 + chartH + 3, pw - 15, pdfColors.text);
      }

      // Watermark
      pdf.setTextColor(...pdfColors.gold);
      pdf.setFontSize(8);
      pdf.text('Monte Xanic - Vendimia', pw - 15, ph - 6, { align: 'right' });

      const safeName = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '');
      pdf.save(`monte-xanic-${safeName}.pdf`);
    } catch (err) {
      console.error('[Charts] Error generando PDF:', err);
      this._showExportToast('✗ Error al generar el archivo PDF');
    }
  },

  // ── Page Export (multi-chart) ─────────────────────────────────

  exportPage(viewId, viewTitle) {
    const container = document.getElementById('view-' + viewId);
    if (!container) { this._showExportToast('Vista no encontrada'); return; }

    const canvases = Array.from(container.querySelectorAll('canvas')).filter(c => {
      const chart = this.instances[c.id];
      return chart && c.offsetParent !== null;
    });

    if (!canvases.length) { this._showExportToast('No hay graficos visibles para exportar'); return; }

    const pad = 40;
    const titleH = 50;
    const chartGap = 30;
    const watermarkH = 30;

    const chartHeights = canvases.map(c => c.height);
    const maxW = Math.max(...canvases.map(c => c.width));
    const totalW = maxW + pad * 2;
    // Reserve extra space for legends (24px per chart that has datasets)
    const legendExtra = canvases.reduce((sum, c) => {
      const chart = this.instances[c.id];
      return sum + (chart && chart.data && chart.data.datasets && chart.data.datasets.length ? 24 : 0);
    }, 0);
    const totalH = titleH + chartHeights.reduce((sum, h) => sum + h + chartGap, 0) + legendExtra + watermarkH + pad;

    const tmp = document.createElement('canvas');
    tmp.width = totalW;
    tmp.height = totalH;
    const ctx = tmp.getContext('2d');

    // Theme-aware colors
    const bgColor = this._getThemeColor('--card') || '#161616';
    const titleColor = this._getThemeColor('--white') || '#FFFFFF';
    const mutedColor = this._getThemeColor('--muted') || '#888';
    const borderGold = this._getThemeColor('--border-gold') || 'rgba(196,160,96,0.35)';

    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, totalW, totalH);

    const date = new Date().toLocaleDateString('es-MX', { year: 'numeric', month: 'long', day: 'numeric' });
    ctx.fillStyle = titleColor;
    ctx.font = '18px "Sackers Gothic Medium", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`${viewTitle} - Monte Xanic`, pad, pad + 6);
    ctx.fillStyle = mutedColor;
    ctx.font = '11px "Sackers Gothic Medium", sans-serif';
    ctx.fillText(date, pad, pad + 22);

    ctx.strokeStyle = borderGold;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad, titleH);
    ctx.lineTo(totalW - pad, titleH);
    ctx.stroke();

    let yOffset = titleH + 10;
    let loaded = 0;

    // Pre-collect legend items for each chart
    const allLegends = canvases.map(c => this._getLegendItems(c.id));

    canvases.forEach((c, i) => {
      const chart = this.instances[c.id];
      if (!chart) { loaded++; return; }
      try {
        const imgSrc = chart.toBase64Image('image/png', 1);
        const img = new Image();
        const myY = yOffset;
        const legendForChart = allLegends[i];
        yOffset += chartHeights[i] + chartGap;
        // Add space for legend if present
        if (legendForChart.length) yOffset += 24;

        img.onload = () => {
          ctx.drawImage(img, pad, myY, c.width, c.height);
          // Draw legend below this chart
          if (legendForChart.length) {
            this._drawLegend(ctx, legendForChart, pad, myY + c.height + 8, maxW, { fontSize: 10, dotRadius: 5 });
          }
          loaded++;
          if (loaded === canvases.length) {
            ctx.fillStyle = 'rgba(196,160,96,0.4)';
            ctx.font = '10px "Sackers Gothic Medium", sans-serif';
            ctx.textAlign = 'right';
            ctx.fillText('Monte Xanic - Vendimia', totalW - pad, totalH - 12);

            const safeName = viewTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '');
            const link = document.createElement('a');
            link.download = `monte-xanic-${safeName}-${new Date().toISOString().slice(0,10)}.png`;
            link.href = tmp.toDataURL('image/png');
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
          }
        };
        img.onerror = () => { loaded++; };
        img.src = imgSrc;
      } catch (err) {
        loaded++;
        console.error('[Charts] Error exporting chart', c.id, err);
      }
    });
  },

  exportPagePDF(viewId, viewTitle) {
    const container = document.getElementById('view-' + viewId);
    if (!container) { this._showExportToast('Vista no encontrada'); return; }

    const canvases = Array.from(container.querySelectorAll('canvas')).filter(c => {
      const chart = this.instances[c.id];
      return chart && c.offsetParent !== null;
    });

    if (!canvases.length) { this._showExportToast('No hay graficos visibles para exportar'); return; }

    try {
      const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
      const pw = pdf.internal.pageSize.getWidth();
      const ph = pdf.internal.pageSize.getHeight();

      // Theme-aware colors
      const pdfColors = this._getPdfThemeColors();

      // Title page
      pdf.setFillColor(...pdfColors.bg);
      pdf.rect(0, 0, pw, ph, 'F');
      pdf.setTextColor(...pdfColors.title);
      pdf.setFontSize(20);
      pdf.text(`${viewTitle} - Monte Xanic`, pw / 2, ph / 2 - 10, { align: 'center' });
      const date = new Date().toLocaleDateString('es-MX', { year: 'numeric', month: 'long', day: 'numeric' });
      pdf.setFontSize(12);
      pdf.setTextColor(...pdfColors.muted);
      pdf.text(date, pw / 2, ph / 2 + 5, { align: 'center' });
      pdf.setTextColor(...pdfColors.gold);
      pdf.setFontSize(8);
      pdf.text('Monte Xanic - Vendimia', pw - 15, ph - 6, { align: 'right' });

      // One page per chart - preserve aspect ratio, include legend
      canvases.forEach(c => {
        const chart = this.instances[c.id];
        if (!chart) return;
        pdf.addPage();
        pdf.setFillColor(...pdfColors.bg);
        pdf.rect(0, 0, pw, ph, 'F');

        const card = c.closest('.chart-card') || c.closest('.explorer-slot');
        const titleEl = card && (card.querySelector('.chart-title') || card.querySelector('.explorer-summary'));
        const chartTitle = titleEl ? titleEl.textContent : c.id;

        pdf.setTextColor(...pdfColors.title);
        pdf.setFontSize(14);
        pdf.text(chartTitle, 15, 18);

        pdf.setDrawColor(...pdfColors.gold);
        pdf.setLineWidth(0.3);
        pdf.line(15, 22, pw - 15, 22);

        // Preserve aspect ratio
        const legendItems = this._getLegendItems(c.id);
        const legendMM = legendItems.length ? 12 : 0;
        const imgData = chart.toBase64Image('image/png', 1);
        const maxChartW = pw - 30;
        const maxChartH = ph - 50 - legendMM;
        const srcRatio = c.width / c.height;
        let cw = maxChartW;
        let ch = cw / srcRatio;
        if (ch > maxChartH) { ch = maxChartH; cw = ch * srcRatio; }
        const cx = 15 + (maxChartW - cw) / 2;
        pdf.addImage(imgData, 'PNG', cx, 26, cw, ch);

        // Legend
        if (legendItems.length) {
          this._drawPdfLegend(pdf, legendItems, 15, 26 + ch + 3, pw - 15, pdfColors.text);
        }

        pdf.setTextColor(...pdfColors.gold);
        pdf.setFontSize(8);
        pdf.text('Monte Xanic - Vendimia', pw - 15, ph - 6, { align: 'right' });
      });

      const safeName = viewTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '');
      pdf.save(`monte-xanic-${safeName}-${new Date().toISOString().slice(0,10)}.pdf`);
    } catch (err) {
      console.error('[Charts] Error generando PDF de vista:', err);
      this._showExportToast('Error al generar el PDF de la vista');
    }
  },

  // ── Explorer Parameterized Charts ──────────────────────────────

  createExplorerChart(canvasId, data, xField, yField, xLabel, yLabel, groupField, colorResolver, opts) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    if (!data.length) { this._drawNoData(canvas, 'Sin datos para esta selección'); return; }

    const groups = this.groupScatterData(data, xField, yField, groupField);
    const showLine = opts && opts.showLine;

    const datasets = Object.entries(groups).map(([name, pts]) => {
      const color = colorResolver(name);
      const sorted = [...pts].sort((a, b) => a.x - b.x);
      return {
        label: name,
        data: sorted,
        borderColor: color,
        backgroundColor: color + '99',
        pointBackgroundColor: color + '99',
        pointBorderColor: color,
        pointRadius: CONFIG.chartDefaults.pointRadius,
        pointHoverRadius: CONFIG.chartDefaults.pointHoverRadius,
        pointBorderWidth: 1,
        borderWidth: showLine ? CONFIG.chartDefaults.borderWidth : 0,
        showLine: !!showLine,
        tension: CONFIG.chartDefaults.tension,
        fill: false
      };
    });

    // Trend lines: 'group' adds one per group in its color, 'all' adds one
    // over every visible point. They carry _trendFor so the legend, the
    // Conectar Lineas toggle and legend clicks can tell them apart.
    const trend = opts && opts.trend;
    if (trend === 'group') {
      datasets.slice().forEach(ds => {
        const t = this._explorerTrendDataset(ds.data, ds.label, ds.borderColor);
        if (t) datasets.push(t);
      });
    } else if (trend === 'all') {
      const t = this._explorerTrendDataset(datasets.flatMap(ds => ds.data), null, this._getThemeColor('--gold-lt') || '#DDB96E');
      if (t) datasets.push(t);
    }

    const tooltip = this.tooltipConfig();
    const pointLabel = tooltip.callbacks.label;
    const pointTitle = tooltip.callbacks.title;
    tooltip.callbacks.title = (items) => {
      const ds = items[0] && items[0].dataset;
      if (ds && ds._fit) return ds.label;
      return pointTitle(items);
    };
    tooltip.callbacks.label = (ctx) => ctx.dataset._fit ? formatFit(ctx.dataset._fit) : pointLabel(ctx);

    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip
        },
        scales: this.axisOpts(xLabel, yLabel),
      }
    });
  },

  // A dashed least-squares line over pts, or null when pts cannot be fitted
  // (fewer than 2 points, or all at the same x). group is the group label it
  // belongs to, or null for the general line.
  _explorerTrendDataset(pts, group, color) {
    const fit = linearFit(pts);
    if (!fit) return null;
    return {
      label: group === null ? 'Tendencia general' : `Tendencia ${group}`,
      data: trendEndpoints(fit),
      _trendFor: group,
      _fit: fit,
      borderColor: color,
      backgroundColor: color,
      borderWidth: 2,
      borderDash: [6, 4],
      pointRadius: 0,
      pointHoverRadius: 4,
      pointHitRadius: 8,
      showLine: true,
      tension: 0,
      fill: false,
      order: -1
    };
  },

  // Recomputes the general trend line of an Explorador chart from the groups
  // currently visible, after a legend click hides or shows one.
  refreshExplorerGeneralTrend(chart) {
    const datasets = chart.data.datasets;
    const idx = datasets.findIndex(ds => ds._fit && ds._trendFor === null);
    if (idx === -1) return;
    const pts = datasets.flatMap((ds, i) =>
      ds._fit || chart.getDatasetMeta(i).hidden ? [] : ds.data);
    const fit = linearFit(pts);
    const meta = chart.getDatasetMeta(idx);
    if (!fit) { meta.hidden = true; return; }
    datasets[idx]._fit = fit;
    datasets[idx].data = trendEndpoints(fit);
    // The line hides with no visible points, but a user-hidden line stays hidden.
    if (!datasets[idx]._userHidden) meta.hidden = false;
  },

  createExplorerBar(canvasId, data, valueField, label, groupField, colorResolver) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    if (!data.length) { this._drawNoData(canvas, 'Sin datos para esta selección'); return; }

    const byGroup = {};
    data.forEach(d => {
      const g = d[groupField] || 'Unknown';
      const val = d[valueField];
      if (typeof val === 'number' && !isNaN(val)) {
        if (!byGroup[g]) byGroup[g] = [];
        byGroup[g].push(d);   // ← row, not val (Wave 1 #1 weighted means)
      }
    });

    const wmean = rows => weightedMean(rows, valueField) ?? 0;
    const labels = Object.keys(byGroup).sort((a, b) => wmean(byGroup[b]) - wmean(byGroup[a]));
    const values = labels.map(g => parseFloat(wmean(byGroup[g]).toFixed(2)));
    const bgColors = labels.map(g => colorResolver(g) + '66');
    const bdColors = labels.map(g => colorResolver(g));

    this._createChart(canvasId, canvas, {
      type: 'bar',
      data: {
        labels,
        datasets: [{
          label,
          data: values,
          backgroundColor: bgColors,
          borderColor: bdColors,
          borderWidth: 1
        }]
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#1C1C1C',
            borderColor: 'rgba(196,160,96,0.5)',
            borderWidth: 1,
            titleColor: '#DDB96E',
            bodyColor: '#D8D0C4',
            callbacks: {
              label: (ctx) => `${label}: ${ctx.parsed.x}`
            }
          }
        },
        scales: {
          x: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          },
          y: {
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: 'transparent' }
          }
        },
      }
    });
  },

  // ── Lazy rendering: only create charts visible in viewport ──
  _lazyQueue: [],
  _lazyObserver: null,

  _initLazyObserver() {
    if (this._lazyObserver) return;
    this._lazyObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        const canvasId = entry.target.id;
        const job = this._lazyQueue.find(j => j.id === canvasId);
        if (job) {
          // Verify canvas is still in an active view panel before rendering
          const panel = entry.target.closest('.view-panel');
          if (panel && !panel.classList.contains('active')) {
            this._lazyObserver.unobserve(entry.target);
            this._lazyQueue = this._lazyQueue.filter(j => j.id !== canvasId);
            return;
          }
          job.fn();
          this._lazyQueue = this._lazyQueue.filter(j => j.id !== canvasId);
          this._lazyObserver.unobserve(entry.target);
        }
      });
    }, { rootMargin: '200px' });
  },

  _lazyRender(canvasId, renderFn) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    // If already visible or no IntersectionObserver, render immediately
    if (!('IntersectionObserver' in window)) { renderFn(); return; }
    this._initLazyObserver();
    // Remove any previous pending job for this canvas
    this._lazyQueue = this._lazyQueue.filter(j => j.id !== canvasId);
    this._lazyObserver.unobserve(canvas);
    // Check if already in viewport
    const rect = canvas.getBoundingClientRect();
    if (rect.top < window.innerHeight + 200 && rect.bottom > -200) {
      renderFn();
    } else {
      this._lazyQueue.push({ id: canvasId, fn: renderFn });
      this._lazyObserver.observe(canvas);
    }
  },

  // Update all berry charts (lazy - only renders visible ones immediately)
  updateBerryCharts(data) {
    this.updateLegend(data);
    // Top charts render immediately
    this.createScatter('chartBrix', data, 'daysPostCrush', 'brix', 'Días Post-Envero', 'Brix (°Bx)');
    this.createScatter('chartAnt', data, 'daysPostCrush', 'tANT', 'Días Post-Envero', 'tANT (ppm ME)');
    this.createScatter('chartPH', data, 'daysPostCrush', 'pH', 'Días Post-Envero', 'pH');
    this.createScatter('chartTA', data, 'daysPostCrush', 'ta', 'Días Post-Envero', 'AT (g/L)');
    // Below-fold charts lazy-render on scroll
    this._lazyRender('chartWeight', () => this.createScatter('chartWeight', data, 'daysPostCrush', 'berryFW', 'Días Post-Envero', 'Peso Baya (g)'));
    this._lazyRender('chartScatter', () => this.createPureScatter('chartScatter', data, 'pH', 'brix', 'pH', 'Brix'));
    this._lazyRender('chartVarBrix', () => this.createBarChart('chartVarBrix', data, 'brix', 'Brix Promedio'));
    this._lazyRender('chartVarAnt', () => this.createBarChart('chartVarAnt', data, 'tANT', 'tANT Promedio'));
    this._lazyRender('chartOrigen', () => this.createOriginCountBar('chartOrigen', data));
    this._lazyRender('chartOriginBrix', () => this.createOriginBarChart('chartOriginBrix', data, 'brix', 'Brix Promedio'));
    this._lazyRender('chartOriginAnt', () => this.createOriginBarChart('chartOriginAnt', data, 'tANT', 'tANT Promedio'));
    this._lazyRender('chartOriginPH', () => this.createOriginBarChart('chartOriginPH', data, 'pH', 'pH Promedio'));
    this._lazyRender('chartOriginTA', () => this.createOriginBarChart('chartOriginTA', data, 'ta', 'AT Promedio'));
  },

  // ── Evolution Chart (WineXRay-style) ─────────────────────────

  // Build evolution data: merge berry + wine data for a lot using berryToWine mapping
  _buildEvolutionData(berryData, wineData) {
    const lots = {};
    // One vintage per lot line: pooling multi-vintage rows merges several
    // seasons into a single días-post-envero series. Keep each lot's LATEST
    // vintage; the global filters already restrict to one vintage when the
    // user picks one.
    const latestVintage = {};
    berryData.forEach(d => {
      if (!d.lotCode || d.vintage == null) return;
      const v = Number(d.vintage);
      if (!(d.lotCode in latestVintage) || v > latestVintage[d.lotCode]) {
        latestVintage[d.lotCode] = v;
      }
    });
    // Berry points
    // A berry reading with no envero date is KEPT with daysPostCrush null: the
    // chart draws it in the "Sin envero" column rather than dropping the lot
    // (xd-ayv). Wine points still need their own day count.
    berryData.forEach(d => {
      if (!d.lotCode) return;
      if (d.vintage != null && Number(d.vintage) !== latestVintage[d.lotCode]) return;
      if (!lots[d.lotCode]) lots[d.lotCode] = { variety: d.variety, appellation: d.appellation, vintage: latestVintage[d.lotCode] ?? null, points: [] };
      lots[d.lotCode].points.push({
        daysPostCrush: hasEnvero(d) ? d.daysPostCrush : null,
        sampleId: d.sampleId,
        sampleDate: d.sampleDate,
        tANT: d.tANT, brix: d.brix, pH: d.pH, ta: d.ta,
        fANT: null, bANT: null, pTAN: null, iRPs: null, ipt: null,
        source: 'berry'
      });
    });
    // Wine points via berryToWine mapping. Keep the peak-antoWX sample per
    // código (consistent with the extraction-ratio join above) so a duplicate
    // código resolves deterministically instead of last-loaded. Unlike that
    // join we do NOT drop below-detection samples: this chart also plots other
    // compounds, so a código whose antoWX is null still keeps a point (nulls
    // simply rank lowest when choosing the peak).
    const wineByCodigo = {};
    wineData.forEach(d => {
      if (!d.codigoBodega) return;
      const prev = wineByCodigo[d.codigoBodega];
      const cur = typeof d.antoWX === 'number' ? d.antoWX : -Infinity;
      const old = prev && typeof prev.antoWX === 'number' ? prev.antoWX : -Infinity;
      if (!prev || cur > old) wineByCodigo[d.codigoBodega] = d;
    });

    Object.entries(CONFIG.berryToWine).forEach(([berryLot, wineLots]) => {
      wineLots.forEach(wl => {
        const w = wineByCodigo[wl];
        if (!w || w.daysPostCrush === null || w.daysPostCrush === undefined) return;
        const target = lots[berryLot];
        if (!target) return;
        // Only join wines from the lot line's own vintage
        const wv = this._wineCodeVintage(wl);
        if (wv != null && target.vintage != null && wv !== target.vintage) return;
        target.points.push({
          daysPostCrush: w.daysPostCrush,
          sampleId: w.codigoBodega,
          sampleDate: w.fecha,
          tANT: w.antoWX, fANT: w.freeANT, bANT: w.boundANT,
          pTAN: w.pTAN, iRPs: w.iRPs, ipt: w.iptSpica,
          brix: w.brix, pH: w.pH, ta: w.at,
          source: 'wine'
        });
      });
    });
    // Sort points within each lot: undated (Sin envero) readings first, by
    // sample date, then the timeline by day count.
    Object.values(lots).forEach(lot => lot.points.sort((a, b) => {
      const ua = a.daysPostCrush === null, ub = b.daysPostCrush === null;
      if (ua !== ub) return ua ? -1 : 1;
      if (ua) return (fechaMuestra(a) ?? '').localeCompare(fechaMuestra(b) ?? '');
      return a.daysPostCrush - b.daysPostCrush;
    }));
    return lots;
  },

  createEvolutionChart(canvasId, data, compounds, berryData, wineData) {
    this.destroy(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    const lots = this._buildEvolutionData(berryData || data, wineData || []);
    if (!Object.keys(lots).length) {
      this._drawNoData(canvas, 'Sin datos de evolución disponibles');
      return;
    }

    const activeCompounds = compounds && compounds.length ? compounds : ['tANT'];
    const compoundMeta = {
      tANT: { label: 'tANT (ppm ME)', color: '#555555' },
      fANT: { label: 'fANT (ppm ME)', color: '#888888' },
      bANT: { label: 'bANT (ppm ME)', color: '#AAAAAA' },
      pTAN: { label: 'pTAN (ppm CE)', color: '#E07060' },
      iRPs: { label: 'iRPs (ppm CE)', color: '#60A8C0' },
      ipt:  { label: 'IPT', color: '#C4A060' }
    };

    const colorBy = Filters.state.colorBy;
    const resolveColor = colorBy === 'origin'
      ? (app) => CONFIG.resolveOriginColor(app)
      : (_, variety) => CONFIG.varietyColors[variety] || '#888';

    const datasets = [];
    const lotEntries = Object.entries(lots);

    // Readings of a lot with no envero date stand in the "Sin envero" column
    // (js/sinEnvero.js) and are never joined into the lot's line: a segment
    // that touches one is drawn transparent.
    const allPoints = lotEntries.flatMap(([, lot]) => lot.points);
    const anySinEnvero = allPoints.some(p => p.daysPostCrush === null);
    const column = anySinEnvero
      ? sinEnveroColumn(allPoints.filter(p => p.daysPostCrush !== null).map(p => p.daysPostCrush))
      : null;
    const toPoint = (p, lotCode, lot, y) => (p.daysPostCrush === null
      ? { x: _applyDaysJitter(column.x, { lotCode }), y, sampleId: p.sampleId, variety: lot.variety,
          appellation: lot.appellation, source: p.source, sampleDate: fechaMuestra(p), _sinEnvero: true }
      : { x: p.daysPostCrush, y, sampleId: p.sampleId, variety: lot.variety,
          appellation: lot.appellation, source: p.source });
    const sinEnveroSegment = (pts) => ({
      borderColor: (ctx) => (pts[ctx.p0DataIndex]?._sinEnvero || pts[ctx.p1DataIndex]?._sinEnvero
        ? 'transparent' : undefined)
    });
    const sinEnveroStyle = (pts, style) => (column ? pts.map(p => (p._sinEnvero ? 'rectRot' : style)) : style);

    lotEntries.forEach(([lotCode, lot]) => {
      const lotColor = resolveColor(lot.appellation, lot.variety);

      // One dataset per compound per lot
      activeCompounds.forEach((compound, ci) => {
        const pts = lot.points
          .filter(p => p[compound] !== null && p[compound] !== undefined && typeof p[compound] === 'number')
          .map(p => toPoint(p, lotCode, lot, p[compound]));
        if (!pts.length) return;

        // Identify last point
        // (a Sin envero reading is never the lot's final point on the timeline)
        const lastIdx = pts[pts.length - 1]._sinEnvero ? -1 : pts.length - 1;
        const radii = pts.map(() => 4);
        const bdColors = pts.map((_, i) => i === lastIdx ? '#DDB96E' : lotColor);
        const bdWidths = pts.map((_, i) => i === lastIdx ? 3 : 0.5);

        datasets.push({
          label: `${lotCode} · ${compoundMeta[compound]?.label || compound}`,
          data: pts,
          borderColor: lotColor,
          backgroundColor: lotColor + '99',
          pointBackgroundColor: pts.map((_, i) => i === lastIdx ? lotColor : lotColor + '99'),
          pointBorderColor: bdColors,
          pointRadius: radii,
          pointBorderWidth: bdWidths,
          pointHoverRadius: 8,
          borderWidth: 2,
          showLine: true,
          tension: 0.3,
          fill: false,
          yAxisID: 'y',
          _lotCode: lotCode,
          pointStyle: sinEnveroStyle(pts, 'circle'),
          segment: sinEnveroSegment(pts),
          borderDash: ci > 0 ? [5, 3] : []
        });
      });

      // Brix on secondary Y-axis (always shown, purple squares)
      const brixPts = lot.points
        .filter(p => p.brix !== null && p.brix !== undefined && typeof p.brix === 'number')
        .map(p => toPoint(p, lotCode, lot, p.brix));
      if (brixPts.length) {
        datasets.push({
          label: `${lotCode} · Brix`,
          data: brixPts,
          borderColor: '#9B59B6',
          backgroundColor: '#9B59B6CC',
          pointBackgroundColor: '#9B59B6',
          pointBorderColor: '#9B59B6',
          pointStyle: sinEnveroStyle(brixPts, 'rect'),
          segment: sinEnveroSegment(brixPts),
          pointRadius: 5,
          pointHoverRadius: 7,
          borderWidth: 1.5,
          showLine: true,
          tension: 0.3,
          fill: false,
          yAxisID: 'y1',
          borderDash: [3, 3],
          _lotCode: lotCode
        });
      }
    });

    if (!datasets.length) {
      this._drawNoData(canvas, 'Sin datos de evolución para los compuestos seleccionados');
      return;
    }

    // Click to highlight a lot, double-click to reset
    const onClick = (evt) => {
      const chart = this.instances[canvasId];
      if (!chart) return;
      const elements = chart.getElementsAtEventForMode(evt, 'nearest', { intersect: true }, true);
      if (!elements.length) return;
      const clickedDs = chart.data.datasets[elements[0].datasetIndex];
      const clickedLot = clickedDs._lotCode;
      if (!clickedLot) return;
      chart.data.datasets.forEach(ds => {
        // Capture the pristine color once, then derive highlight/dim from it.
        // (The old code stripped 2 hex chars off borderColor on every click,
        // which corrupts plain #rrggbb colors and degrades them cumulatively.)
        if (ds._baseColor == null) ds._baseColor = ds.borderColor;
        if (ds._lotCode === clickedLot) {
          ds.borderColor = ds._baseColor;
          ds.borderWidth = ds.yAxisID === 'y1' ? 1.5 : 2;
        } else {
          ds.borderColor = ds._baseColor + '55';
          ds.borderWidth = 1;
        }
      });
      chart.update();
    };
    const xAxis = {
      title: { display: true, text: 'Días Post-Envero', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
      ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
      grid: { color: CONFIG.chartDefaults.gridColor }
    };
    const xScale = column ? sinEnveroAxis(xAxis, column) : xAxis;

    const onDblClick = () => {
      const chart = this.instances[canvasId];
      if (!chart) return;
      chart.data.datasets.forEach(ds => {
        if (ds._baseColor != null) ds.borderColor = ds._baseColor;
        ds.borderWidth = ds.yAxisID === 'y1' ? 1.5 : 2;
      });
      chart.update();
    };

    this._createChart(canvasId, canvas, {
      type: 'scatter',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'nearest', intersect: true },
        onClick,
        plugins: {
          legend: {
            display: true,
            position: 'top',
            labels: {
              color: CONFIG.chartDefaults.tickColor,
              font: { size: 8, family: 'Sackers Gothic Medium' },
              boxWidth: 10,
              padding: 6,
              filter: (item) => !item.text.includes('Brix') || item.datasetIndex < 5
            }
          },
          tooltip: {
            ...this.tooltipConfig(),
            callbacks: {
              ...this.tooltipConfig().callbacks,
              label: (ctx) => {
                const r = ctx.raw;
                const lines = [];
                if (r.sampleId) lines.push(`Lote: ${r.sampleId}`);
                if (r.source) lines.push(`Fuente: ${r.source === 'berry' ? 'Baya' : 'Vino'}`);
                lines.push(`${ctx.dataset.label}: ${typeof r.y === 'number' ? r.y.toFixed(2) : r.y}`);
                if (r._sinEnvero) {
                  lines.push('Sin fecha de envero');
                  if (r.sampleDate) lines.push(`Fecha: ${r.sampleDate}`);
                } else {
                  lines.push(`DPE: ${r.x}`);
                }
                return lines;
              }
            }
          }
        },
        scales: {
          x: xScale,
          y: {
            position: 'left',
            title: { display: true, text: 'Fenólicos (ppm)', color: '#6B6B6B', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: CONFIG.chartDefaults.tickColor, font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { color: CONFIG.chartDefaults.gridColor }
          },
          y1: {
            position: 'right',
            title: { display: true, text: 'Brix (°Bx)', color: '#9B59B6', font: { size: 9, family: 'Sackers Gothic Medium' } },
            ticks: { color: '#9B59B6', font: { size: 9, family: 'Sackers Gothic Medium' } },
            grid: { drawOnChartArea: false },
            min: 0,
            max: 30
          }
        },
      }
    });

    // Attach double-click handler
    canvas.ondblclick = onDblClick;
  },

  updateEvolutionChart() {
    const canvas = document.getElementById('chartEvolution');
    if (!canvas) return;

    // Read selected compounds from UI
    const checkboxes = document.querySelectorAll('.evo-compound-toggle:checked');
    const compounds = Array.from(checkboxes).map(cb => cb.value);
    if (!compounds.length) compounds.push('tANT');

    const berryData = Filters.getFiltered();
    const wineData = DataStore.wineRecepcion;

    this.createEvolutionChart('chartEvolution', berryData, compounds, berryData, wineData);
  },

  // Render a small forecast chart for one varietal-ranch card.
  // `axis` is 'brix' or 'ant'. `ctx` contains { prediction, target, today, current }
  // - uses prediction.brixFit/brixComb (or antFit/antComb), target.brixTarget /
  // target.antTarget, and the raw current-vintage sample list to draw the
  // observed line, dashed projection, translucent gray confidence cone, and
  // dashed green target line. Reuses CONFIG.predictionColors.
  //
  // NOTE: project does not include chartjs-adapter-date-fns, so the x-axis is
  // numeric "days since first observed sample" (linear scale) instead of a
  // Chart.js time scale. Day 0 = first sample for this varietal-ranch.
  renderPredictionMini(canvas, ctx, axis) {
    if (!canvas || !ctx) return;
    const { prediction, target, today } = ctx;
    const C = CONFIG.predictionColors;

    const sortedCurrent = ctx.current
      .slice()
      .sort((a, b) => a.sampleDate - b.sampleDate);
    if (sortedCurrent.length === 0) return;
    const dayMs = 86_400_000;
    const t0 = sortedCurrent[0].sampleDate.getTime();
    const dayOf = ms => (ms - t0) / dayMs;
    const yOf = s => axis === 'brix' ? s.brix
                   : axis === 'ant'  ? s.ant
                   : s.pH;
    const observed = sortedCurrent
      .filter(s => Number.isFinite(yOf(s)))
      .map(s => ({ x: dayOf(s.sampleDate.getTime()), y: yOf(s) }));
    if (observed.length === 0) return;

    const etaDays = axis === 'brix' ? prediction.samplesProjected.brixEta
                  : axis === 'ant'  ? prediction.samplesProjected.antEta
                  : prediction.samplesProjected.phEta;
    const horizonDays = Number.isFinite(etaDays) ? Math.max(etaDays + 5, 5) : 21;
    const todayX = dayOf(today.getTime());
    const horizonEndX = todayX + horizonDays;
    const fit  = axis === 'brix' ? prediction.brixFit  : axis === 'ant' ? prediction.antFit  : prediction.phFit;
    const comb = axis === 'brix' ? prediction.brixComb : axis === 'ant' ? prediction.antComb : prediction.phComb;
    if (!fit || !Number.isFinite(comb?.betaPost)) return;
    const tToday = todayX;
    const projAtDays = d => {
      const yhatToday = fit.alpha + fit.beta * tToday;
      return yhatToday + comb.betaPost * d;
    };
    const projection = [];
    for (let d = 0; d <= horizonDays; d += 1) {
      projection.push({ x: todayX + d, y: projAtDays(d) });
    }
    const sigmaY = Math.sqrt(Math.max(0, fit.sigma2));
    const cone = [];
    for (let d = 0; d <= horizonDays; d += 1) {
      const y = projAtDays(d);
      const wY = 1.96 * Math.sqrt(sigmaY * sigmaY + (d * Math.sqrt(comb.sigmaBeta2Post)) ** 2);
      cone.push({ x: todayX + d, yLo: y - wY, yHi: y + wY });
    }

    const targetY = axis === 'brix' ? target.brixTarget
                  : axis === 'ant'  ? target.antTarget
                  : target.phTarget;
    const datasets = [
      { label: 'Banda confianza',
        type: 'line', borderColor: 'transparent',
        backgroundColor: C.cone, fill: '+1',
        data: cone.map(p => ({ x: p.x, y: p.yHi })),
        pointRadius: 0, tension: 0, order: 1 },
      { label: 'Banda inferior',
        type: 'line', borderColor: 'transparent',
        data: cone.map(p => ({ x: p.x, y: p.yLo })),
        pointRadius: 0, tension: 0, order: 1 },
      { label: 'Observado',
        type: 'line', borderColor: C.line, borderWidth: 1.6,
        backgroundColor: C.line, data: observed,
        pointRadius: 2.4, tension: 0, order: 2 },
      { label: 'Proyección',
        type: 'line', borderColor: C.projection, borderWidth: 1.6,
        borderDash: [3, 3], data: projection,
        pointRadius: 0, tension: 0, order: 2 },
    ];
    if (targetY != null) {
      datasets.push({
        label: 'Objetivo', type: 'line',
        borderColor: C.target, borderWidth: 1, borderDash: [2, 3],
        data: [
          { x: observed[0].x, y: targetY },
          { x: horizonEndX,   y: targetY },
        ],
        pointRadius: 0, tension: 0, order: 0,
      });
    }

    // Destroy any chart already bound to this canvas (Chart.js throws on
    // double-init) before registering under the canvas id.
    const existingChart = Chart.getChart(canvas);
    if (existingChart) existingChart.destroy();
    const canvasId = canvas.id || `pred-${axis}-${Math.random().toString(36).slice(2,8)}`;
    if (this.instances[canvasId]) { this.instances[canvasId].destroy(); }
    const unit = this._predUnit(axis);
    const fmtVal = v => axis === 'brix' ? `${Number(v).toFixed(1)} ${unit}`
                  : axis === 'ant' ? `${Math.round(Number(v))} ${unit}`
                  : Number(v).toFixed(2);
    const fmtDate = xDays => this._predFecha(t0, xDays, { day: 'numeric', month: 'short' });
    this.instances[canvasId] = new Chart(canvas, {
      type: 'line',
      data: { datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: 'nearest', intersect: false, axis: 'x' },
        scales: {
          x: { type: 'linear', ticks: { font: { size: 9 } } },
          y: { ticks: { font: { size: 9 } } },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: true,
            filter: item => {
              const lbl = item.dataset.label;
              return lbl === 'Observado' || lbl === 'Proyección';
            },
            callbacks: {
              title: items => fmtDate(items[0].parsed.x),
              label: item => `${item.dataset.label}: ${fmtVal(item.parsed.y)}`,
            },
          },
        },
        animation: { duration: 0 },
      },
    });
  },

  renderPredictionDetail(canvas, ctx, axis) {
    if (!canvas || !ctx) return;
    const { prediction, target, today } = ctx;
    const C = CONFIG.predictionColors;

    const sortedCurrent = ctx.current
      .slice()
      .sort((a, b) => a.sampleDate - b.sampleDate);
    if (sortedCurrent.length === 0) return;
    const dayMs = 86_400_000;
    const t0 = sortedCurrent[0].sampleDate.getTime();
    const dayOf = ms => (ms - t0) / dayMs;
    const yOf = s => axis === 'brix' ? s.brix
                   : axis === 'ant'  ? s.ant
                   : s.pH;
    const observed = sortedCurrent
      .filter(s => Number.isFinite(yOf(s)))
      .map(s => ({ x: dayOf(s.sampleDate.getTime()), y: yOf(s) }));
    if (observed.length === 0) return;
    const etaDays = axis === 'brix' ? prediction.samplesProjected.brixEta
                  : axis === 'ant'  ? prediction.samplesProjected.antEta
                  : prediction.samplesProjected.phEta;
    const horizonDays = Number.isFinite(etaDays) ? Math.max(etaDays + 5, 5) : 21;
    const todayX = dayOf(today.getTime());
    const horizonEndX = todayX + horizonDays;
    const fit  = axis === 'brix' ? prediction.brixFit  : axis === 'ant' ? prediction.antFit  : prediction.phFit;
    const comb = axis === 'brix' ? prediction.brixComb : axis === 'ant' ? prediction.antComb : prediction.phComb;
    if (!fit || !Number.isFinite(comb?.betaPost)) return;
    const tToday = todayX;
    const projAtDays = d => {
      const yhatToday = fit.alpha + fit.beta * tToday;
      return yhatToday + comb.betaPost * d;
    };
    const projection = [];
    for (let d = 0; d <= horizonDays; d += 1) {
      projection.push({ x: todayX + d, y: projAtDays(d) });
    }
    const sigmaY = Math.sqrt(Math.max(0, fit.sigma2));
    const cone = [];
    for (let d = 0; d <= horizonDays; d += 1) {
      const y = projAtDays(d);
      const wY = 1.96 * Math.sqrt(sigmaY * sigmaY + (d * Math.sqrt(comb.sigmaBeta2Post)) ** 2);
      cone.push({ x: todayX + d, yLo: y - wY, yHi: y + wY });
    }

    const targetY = axis === 'brix' ? target.brixTarget
                  : axis === 'ant'  ? target.antTarget
                  : target.phTarget;
    const datasets = [
      { label: 'Banda confianza',
        type: 'line', borderColor: 'transparent',
        backgroundColor: C.cone, fill: '+1',
        data: cone.map(p => ({ x: p.x, y: p.yHi })),
        pointRadius: 0, tension: 0, order: 1 },
      { label: 'Banda inferior',
        type: 'line', borderColor: 'transparent',
        data: cone.map(p => ({ x: p.x, y: p.yLo })),
        pointRadius: 0, tension: 0, order: 1 },
      { label: 'Observado',
        type: 'line', borderColor: C.line, borderWidth: 2,
        backgroundColor: C.line, data: observed,
        pointRadius: 3.5, tension: 0, order: 2 },
      { label: 'Proyección',
        type: 'line', borderColor: C.projection, borderWidth: 2,
        borderDash: [4, 4], data: projection,
        pointRadius: 0, tension: 0, order: 2 },
    ];
    if (targetY != null) {
      datasets.push({
        label: 'Objetivo', type: 'line',
        borderColor: C.target, borderWidth: 1.5, borderDash: [3, 4],
        data: [
          { x: observed[0].x, y: targetY },
          { x: horizonEndX,   y: targetY },
        ],
        pointRadius: 0, tension: 0, order: 0,
      });
    }

    // Destroy any chart already bound to this canvas (Chart.js throws on
    // double-init) before registering under the canvas id.
    const existingChart = Chart.getChart(canvas);
    if (existingChart) existingChart.destroy();
    const canvasId = canvas.id || `pred-detail-${axis}-${Math.random().toString(36).slice(2,8)}`;
    if (this.instances[canvasId]) { this.instances[canvasId].destroy(); }
    const unit = this._predUnit(axis);
    const fmtVal = v => axis === 'brix' ? `${Number(v).toFixed(1)} ${unit}`
                  : axis === 'ant' ? `${Math.round(Number(v))} ${unit}`
                  : Number(v).toFixed(2);
    const fmtDate = xDays => this._predFecha(t0, xDays, { weekday: 'short', day: 'numeric', month: 'short' });
    this.instances[canvasId] = new Chart(canvas, {
      type: 'line',
      data: { datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: 'nearest', intersect: false, axis: 'x' },
        scales: {
          x: { type: 'linear', ticks: { font: { size: 11 } } },
          y: { ticks: { font: { size: 11 } } },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: true,
            filter: item => {
              const lbl = item.dataset.label;
              return lbl === 'Observado' || lbl === 'Proyección' || lbl === 'Objetivo';
            },
            callbacks: {
              title: items => fmtDate(items[0].parsed.x),
              label: item => `${item.dataset.label}: ${fmtVal(item.parsed.y)}`,
            },
          },
        },
        animation: { duration: 300 },
      },
    });
  }
};
