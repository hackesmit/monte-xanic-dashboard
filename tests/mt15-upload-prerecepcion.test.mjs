// MT.15 — Pre-recepción parser: XLSX → mediciones_tecnicas (unified).
// Header row auto-detected; PENDIENTE and missing reporte → rejected.
// Round 34 unified pre_receptions into mediciones_tecnicas — uploaded rows
// land in the same canonical table as form-entered ones, distinguished by
// `source: 'upload'` vs the form's `source: 'form'`.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { prerecepcionParser } from '../js/upload/prerecepcion.js';

function asFakeFile(buffer, name) {
  return {
    name,
    size: buffer.byteLength,
    async arrayBuffer() { return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength); },
  };
}

async function loadFixture() {
  const buf = await readFile(new URL('./fixtures/prerecepcion_sample.xlsx', import.meta.url));
  return asFakeFile(buf, 'prerecepcion_sample.xlsx');
}

describe('MT.15 — Pre-recepción parser', () => {
  it('targets mediciones_tecnicas with medicion_code conflict key (R35 unification)', async () => {
    const file = await loadFixture();
    const result = await prerecepcionParser.parse(file);
    assert.equal(result.targets.length, 1);
    assert.equal(result.targets[0].table, 'mediciones_tecnicas');
    assert.equal(result.targets[0].conflictKey, 'medicion_code');
  });

  it("tags every row with source: 'upload' for provenance (R35)", async () => {
    const file = await loadFixture();
    const result = await prerecepcionParser.parse(file);
    const rows = result.targets[0].rows;
    assert.ok(rows.length > 0, 'fixture must produce at least one row');
    assert.ok(rows.every(r => r.source === 'upload'),
      "every parser-emitted row must carry source: 'upload' so it's distinguishable from form-entered rows");
  });

  it('auto-detects the header row', async () => {
    const file = await loadFixture();
    const result = await prerecepcionParser.parse(file);
    const rows = result.targets[0].rows;
    // 4 data rows in fixture; 2 valid (MT-24-001, MT-24-002), 2 rejected
    assert.equal(rows.length, 2);
  });

  it('rejects rows where report_code is missing', async () => {
    const file = await loadFixture();
    const result = await prerecepcionParser.parse(file);
    const missing = result.rejected.find(r => r.motivo_rechazo === 'Reporte faltante');
    assert.ok(missing);
  });

  it('rejects rows where report_code is PENDIENTE', async () => {
    const file = await loadFixture();
    const result = await prerecepcionParser.parse(file);
    const pendiente = result.rejected.find(r => r.motivo_rechazo === 'Reporte pendiente');
    assert.ok(pendiente);
  });

  it('maps all source columns correctly on a valid row', async () => {
    const file = await loadFixture();
    const result = await prerecepcionParser.parse(file);
    const first = result.targets[0].rows.find(r => r.medicion_code === 'MT-24-001');
    assert.ok(first, 'MT-24-001 row missing');
    assert.equal(first.variety, 'Chardonnay');
    assert.equal(first.supplier, 'Monte Xanic');
    assert.equal(first.lot_code, '24CHMX-1B');
    assert.equal(first.total_bins, 18);
    assert.equal(first.bin_unit, 'bins');
    assert.equal(first.tons_received, 5.863);
    assert.equal(first.brix, 16.8);
    assert.equal(first.ph, 3.47);
    assert.equal(first.at, 8.55);
    assert.equal(first.health_madura, 150);
    assert.equal(first.vintage_year, 2024);
  });

  it('extracts vintage_year from medicion_date or reception_date', async () => {
    const file = await loadFixture();
    const result = await prerecepcionParser.parse(file);
    const rows = result.targets[0].rows;
    assert.ok(rows.every(r => r.vintage_year === 2024));
  });

  it('throws a Spanish error when the Pre-recepción sheet is missing', async () => {
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['foo'],['bar']]), 'OtroSheet');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const file = asFakeFile(Buffer.from(buf), 'wrongsheet.xlsx');
    await assert.rejects(() => prerecepcionParser.parse(file), /Pre-recepci/i);
  });

  // Regression for Round 30: live workbooks store dates as real Excel date
  // cells (not ISO text). With `raw: false` SheetJS used to return locale-
  // formatted strings ("21/08/2024"), which Postgres rejected as
  // "date/time field value out of range". The parser must now route date
  // columns through normalizeDate so real date cells emerge as ISO strings
  // regardless of the workbook's locale format code.
  it('parses real Excel date cells to ISO YYYY-MM-DD (DMY-formatted workbook)', async () => {
    const XLSX = await import('xlsx');
    const headers = [
      'Vintrace','No. Reporte','Fecha recepción de uva','Fecha medición técnica',
      'Total','Bins/Jabas','Toneladas totales','Proveedor','Variedad',
      'Lote de campo','Fecha análisis laboratorio',
    ];
    const aoa = [
      ['MEDICIÓN TÉCNICA DE LA UVA','','','','','','','','','',''],
      ['','','','','','','','','','',''],
      headers,
      ['VT-1','MT-25-001', new Date(Date.UTC(2024, 7, 20)), new Date(Date.UTC(2024, 7, 21)),
        18,'bins',5.5,'Monte Xanic','Cabernet Sauvignon','25CSMX-1', new Date(Date.UTC(2024, 7, 22))],
    ];
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    // Force a DMY format code on the date columns so the bug path (raw:false
    // would have rendered "20/08/2024") is exercised by the test.
    for (const cellAddr of ['C4','D4','K4']) {
      const cell = sheet[cellAddr];
      if (cell) cell.z = 'dd/mm/yyyy';
    }
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Pre-recepción');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
    const file = asFakeFile(Buffer.from(buf), 'live_dmy.xlsx');

    const result = await prerecepcionParser.parse(file);
    const row = result.targets[0].rows.find(r => r.medicion_code === 'MT-25-001');
    assert.ok(row, 'MT-25-001 row missing');
    assert.equal(row.reception_date, '2024-08-20',
      'reception_date must be ISO YYYY-MM-DD, not the workbook-locale display string');
    assert.equal(row.medicion_date, '2024-08-21',
      'medicion_date must be ISO YYYY-MM-DD');
    assert.equal(row.lab_date, '2024-08-22',
      'lab_date must be ISO YYYY-MM-DD');
  });

  it('parses real Excel date cells from MDY-formatted workbooks identically (locale-independent)', async () => {
    // Same Date underlying value, but stored under an MDY format code (the
    // shape Round 30 saw in `Xanic info/prerecepcion_actualizado (1).xlsx`).
    // Result must match the DMY case above — proving the fix uses the
    // underlying date, not the locale format string.
    const XLSX = await import('xlsx');
    const headers = ['Vintrace','No. Reporte','Fecha recepción de uva','Fecha medición técnica','Total','Bins/Jabas','Toneladas totales','Proveedor','Variedad','Lote de campo'];
    const aoa = [
      ['MEDICIÓN TÉCNICA DE LA UVA','','','','','','','','',''],
      ['','','','','','','','','',''],
      headers,
      ['VT-2','MT-25-002', new Date(Date.UTC(2024, 7, 20)), new Date(Date.UTC(2024, 7, 21)),
        18,'bins',5.5,'Monte Xanic','Merlot','25MEMX-1'],
    ];
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    for (const cellAddr of ['C4','D4']) {
      const cell = sheet[cellAddr];
      if (cell) cell.z = 'm/d/yy';
    }
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Pre-recepción');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
    const file = asFakeFile(Buffer.from(buf), 'live_mdy.xlsx');

    const result = await prerecepcionParser.parse(file);
    const row = result.targets[0].rows.find(r => r.medicion_code === 'MT-25-002');
    assert.ok(row, 'MT-25-002 row missing');
    assert.equal(row.reception_date, '2024-08-20');
    assert.equal(row.medicion_date, '2024-08-21');
  });

  // Regression for Round 32: live `prerecepcion_actualizado (1).xlsx` row
  // MT-24-011 has total_bins=37.5 (a half-bin / mixed-lot value). Schema is
  // being widened from INT to NUMERIC to preserve the value. The parser must
  // pass the fractional number through unchanged — not silently round, not
  // reject — so the schema is the single source of truth for what's valid.
  it('passes fractional total_bins through unchanged (no rounding, no reject)', async () => {
    const XLSX = await import('xlsx');
    const headers = ['Vintrace','No. Reporte','Fecha medición técnica','Total','Bins/Jabas','Variedad','Lote de campo'];
    const aoa = [
      ['MEDICIÓN TÉCNICA DE LA UVA','','','','','',''],
      ['','','','','','',''],
      headers,
      ['VT-11','MT-24-011', new Date(Date.UTC(2024, 7, 21)), 37.5, 'bins', 'Cabernet Sauvignon', '24CSMX-11'],
    ];
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Pre-recepción');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
    const file = asFakeFile(Buffer.from(buf), 'fractional_total_bins.xlsx');

    const result = await prerecepcionParser.parse(file);
    const row = result.targets[0].rows.find(r => r.medicion_code === 'MT-24-011');
    assert.ok(row, 'MT-24-011 row should be in targets[0].rows, not rejected');
    assert.equal(row.total_bins, 37.5,
      'total_bins must be preserved verbatim — schema NUMERIC accepts it');
    assert.equal(result.rejected.find(r => r.row['No. Reporte'] === 'MT-24-011'), undefined,
      'MT-24-011 must not be in rejected');
  });

  // Round 32 Option B — defense-in-depth: a row whose INT-typed column is
  // fractional (here health_madura=150.5) must be rejected at the parser
  // layer with a Spanish motivo_rechazo naming the column. Without this
  // check the row would reach Postgres and trigger an opaque
  // "invalid input syntax for type integer" rejection that blocks the
  // whole batch — the same failure mode that drove Round 32.
  it('rejects rows where an INT-typed column has a fractional value', async () => {
    const XLSX = await import('xlsx');
    const headers = ['Vintrace','No. Reporte','Fecha medición técnica','Variedad','Lote de campo','Bayas Maduras'];
    const aoa = [
      ['MEDICIÓN TÉCNICA','','','','',''],
      ['','','','','',''],
      headers,
      ['VT-50','MT-24-050', new Date(Date.UTC(2024, 7, 21)), 'Cabernet Sauvignon', '24CSMX-50', 150.5],
    ];
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Pre-recepción');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
    const file = asFakeFile(Buffer.from(buf), 'fractional_int.xlsx');

    const result = await prerecepcionParser.parse(file);
    assert.equal(result.targets[0].rows.find(r => r.medicion_code === 'MT-24-050'), undefined,
      'MT-24-050 must NOT be in targets[0].rows — fractional INT must be rejected');
    const rejected = result.rejected.find(r => r.row['No. Reporte'] === 'MT-24-050');
    assert.ok(rejected, 'MT-24-050 must appear in rejected[]');
    assert.match(rejected.motivo_rechazo, /health_madura/,
      'motivo_rechazo must name the offending column for the user to fix it');
    assert.match(rejected.motivo_rechazo, /entero|integer/i,
      'motivo_rechazo must indicate the value is not an integer');
  });

  // Round 33 — PostgREST rejects bulk inserts with "All object keys must
  // match" when rows have heterogeneous key sets. The conditional
  // `if (dateStr) … obj.vintage_year = y` block leaves vintage_year off
  // any row without a usable date. All rows must carry the same key set
  // (vintage_year may be null but must be present).
  it('produces uniform key sets across rows even when vintage_year is not derivable', async () => {
    const XLSX = await import('xlsx');
    const headers = ['Vintrace','No. Reporte','Fecha medición técnica','Fecha recepción de uva','Variedad','Lote de campo'];
    const aoa = [
      ['MEDICIÓN TÉCNICA','','','','',''],
      ['','','','','',''],
      headers,
      ['VT-A','MT-24-A01', new Date(Date.UTC(2024, 7, 21)), new Date(Date.UTC(2024, 7, 20)), 'Cabernet Sauvignon', '24CSMX-1'],
      ['VT-B','MT-24-A02', null, null, 'Merlot', '24MEMX-1'],
    ];
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Pre-recepción');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
    const file = asFakeFile(Buffer.from(buf), 'mixed_dates.xlsx');

    const result = await prerecepcionParser.parse(file);
    const rows = result.targets[0].rows;
    assert.equal(rows.length, 2, 'both rows must be accepted');

    const k0 = Object.keys(rows[0]).sort();
    const k1 = Object.keys(rows[1]).sort();
    assert.deepEqual(k0, k1,
      'all rows must share the same key set — PostgREST rejects mixed-shape arrays');
    assert.ok(k0.includes('vintage_year'), 'vintage_year must be a key on every row');
    assert.ok(k0.includes('source'),
      "source must be a key on every row (R35 — required for the unified mediciones_tecnicas insert to share keys with form-entered rows)");

    const a01 = rows.find(r => r.medicion_code === 'MT-24-A01');
    const a02 = rows.find(r => r.medicion_code === 'MT-24-A02');
    assert.equal(a01.vintage_year, 2024, 'derivable vintage_year must populate');
    assert.equal(a02.vintage_year, null, 'non-derivable vintage_year must be null, not absent');
  });
});

// xd-vye: a 1 January row kept the year before in the lab's zone, because the
// vintage came from new Date('YYYY-MM-DD').getFullYear() (UTC midnight read in
// local time). npm test runs this file under TZ=America/Tijuana too.
describe('MT.15 - vintage_year of a 1 January row (xd-vye)', () => {
  it('reads 2025-01-01 as 2025 in every zone, and 2024-12-31 as 2024', async () => {
    const XLSX = await import('xlsx');
    const headers = ['Vintrace','No. Reporte','Fecha medición técnica','Fecha recepción de uva','Variedad','Lote de campo'];
    const aoa = [
      ['MEDICIÓN TÉCNICA','','','','',''],
      ['','','','','',''],
      headers,
      ['VT-A','MT-25-J01', new Date(Date.UTC(2025, 0, 1)), null, 'Cabernet Sauvignon', '25CSMX-1'],
      ['VT-B','MT-24-D31', new Date(Date.UTC(2024, 11, 31)), null, 'Merlot', '24MEMX-1'],
      ['VT-C','MT-25-J02', null, '2025-01-01', 'Merlot', '25MEMX-1'],
    ];
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Pre-recepción');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
    const result = await prerecepcionParser.parse(asFakeFile(Buffer.from(buf), 'jan1.xlsx'));
    const rows = result.targets[0].rows;
    const by = (c) => rows.find(r => r.medicion_code === c);
    assert.equal(by('MT-25-J01').medicion_date, '2025-01-01');
    assert.equal(by('MT-25-J01').vintage_year, 2025);
    assert.equal(by('MT-24-D31').vintage_year, 2024);
    assert.equal(by('MT-25-J02').vintage_year, 2025);
  });
});

// Vendimia 2026 format (RG- Prerecepcion Vendimia 2026.xlsx, from the winery,
// 2026-08-12). The workbook heads the evaluator columns on the banner row
// above the main header row, drops the seed block and the WineXray/polyphenol
// columns, and renames the anthocyanin column to 'Antocianinas (ppm)'.
async function load2026() {
  const buf = await readFile(new URL('./fixtures/prerecepcion_2026_sample.xlsx', import.meta.url));
  return asFakeFile(buf, 'prerecepcion_2026_sample.xlsx');
}

describe('MT.15 — Pre-recepción parser, Vendimia 2026 format', () => {
  it('finds the real header row even though the banner row is now dense', async () => {
    // Regression guard. The seven evaluator labels pushed the banner row past
    // the old "first row with >=5 non-null cells" rule, so header detection
    // selected the banner and the parse died with every required header
    // missing. Detection now scores candidate rows by recognised columns.
    const result = await prerecepcionParser.parse(await load2026());
    const rows = result.targets[0].rows;
    assert.equal(rows.length, 4);
    assert.equal(rows[0].medicion_code, 'MT-26-001');
    assert.equal(rows[0].variety, 'Chenin Blanc');
  });

  it('reads the three evaluator columns per axis into one panel', async () => {
    const result = await prerecepcionParser.parse(await load2026());
    const row = result.targets[0].rows.find(r => r.medicion_code === 'MT-26-001');
    assert.deepEqual(row.evaluaciones, [
      { evaluador: null, sanidad: 'Muy limpio', madurez: 'Buena' },
      { evaluador: null, sanidad: 'Muy limpio', madurez: 'Parcial' },
      { evaluador: null, sanidad: 'Limpio',     madurez: 'Baja' },
    ]);
  });

  it('pairs each evaluator across both axes by their sheet position', async () => {
    const result = await prerecepcionParser.parse(await load2026());
    const row = result.targets[0].rows.find(r => r.medicion_code === 'MT-26-003');
    // Evaluator 1 graded both axes; evaluator 2 graded madurez only.
    assert.deepEqual(row.evaluaciones, [
      { evaluador: null, sanidad: 'Limpio', madurez: 'Sobresaliente' },
      { evaluador: null, sanidad: null,     madurez: 'Sobresaliente' },
    ]);
  });

  it('derives the consensus scalars the pre-panel readers still consume', async () => {
    const result = await prerecepcionParser.parse(await load2026());
    const byCode = Object.fromEntries(result.targets[0].rows.map(r => [r.medicion_code, r]));
    // sanidad mean(4,4,3) = 3.67, nearest label is Muy limpio;
    // madurez mean(+1,0,-1) = 0, nearest label is Parcial.
    assert.equal(byCode['MT-26-001'].health_grade, 'Muy limpio');
    assert.equal(byCode['MT-26-001'].phenolic_maturity, 'Parcial');
    // A single evaluator is its own consensus, including the zero grade.
    assert.equal(byCode['MT-26-002'].health_grade, 'Contaminado');
    // Nobody graded madurez, so it stays unset rather than defaulting.
    assert.equal(byCode['MT-26-002'].phenolic_maturity, null);
  });

  it('leaves the panel empty when no evaluator graded the row', async () => {
    const result = await prerecepcionParser.parse(await load2026());
    const row = result.targets[0].rows.find(r => r.medicion_code === 'MT-26-004');
    assert.deepEqual(row.evaluaciones, []);
    assert.equal(row.health_grade, null);
    assert.equal(row.phenolic_maturity, null);
  });

  it('keeps one key shape across the batch so PostgREST accepts it', async () => {
    const result = await prerecepcionParser.parse(await load2026());
    const shapes = new Set(result.targets[0].rows.map(r => Object.keys(r).sort().join(',')));
    assert.equal(shapes.size, 1, 'PostgREST rejects mixed-shape arrays');
  });

  it('maps the renamed and newly-kept lab columns', async () => {
    const result = await prerecepcionParser.parse(await load2026());
    const row = result.targets[0].rows[0];
    assert.equal(row.av, 0);                  // 'AV (g/L)' had no column before
    assert.equal(row.bunch_avg_weight_g, 204.66); // 'Peso de racimo (g)' key was wrong
    assert.ok('antocianos' in row, "'Antocianinas (ppm)' must land in antocianos");
  });
});

// Lucy (cross-vendor adversarial review, 2026-08-12) BLOCKER: the parser
// derived the consensus scalars for every workbook, so re-uploading a
// pre-2026 file sent health_grade: null and phenolic_maturity: null. The
// upsert conflicts on medicion_code, so those nulls would overwrite grades a
// winemaker had entered through the form. A workbook with no evaluator
// columns must stay silent about the columns it knows nothing about.
describe('MT.15 — Pre-recepción parser, legacy workbooks keep their silence', () => {
  it('omits the panel columns entirely when the sheet has no evaluators', async () => {
    const result = await prerecepcionParser.parse(await loadFixture());
    const rows = result.targets[0].rows;
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.ok(!('evaluaciones' in row),
        'a pre-2026 workbook must not send evaluaciones');
      assert.ok(!('health_grade' in row),
        'sending health_grade: null would erase a form-entered grade on upsert');
      assert.ok(!('phenolic_maturity' in row),
        'sending phenolic_maturity: null would erase a form-entered grade on upsert');
    }
  });

  it('still emits one key shape per batch for legacy workbooks', async () => {
    const result = await prerecepcionParser.parse(await loadFixture());
    const shapes = new Set(result.targets[0].rows.map(r => Object.keys(r).sort().join(',')));
    assert.equal(shapes.size, 1, 'PostgREST rejects mixed-shape arrays');
  });
});
