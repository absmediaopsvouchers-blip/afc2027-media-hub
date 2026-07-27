'use strict';

/**
 * Executive-ready Excel (.xlsx) export engine for the Media Hub.
 *
 * Produces styled workbooks with a "Summary" tab (report metadata + KPIs) and a
 * "Data" tab (a fully formatted table: navy header, zebra rows, thin gridlines,
 * auto-fit columns, native data types and colour-coded status badges).
 *
 * Runs server-side (Node) via exceljs; the browser MEO Desk Portal has a
 * matching engine in its own src/lib/xlsx.js so both suites look identical.
 */

const ExcelJS = require('exceljs');

const SYSTEM_NAME = 'Media Hub PWA';

// ARGB palette (exceljs wants 8-digit ARGB).
const C = {
  navy: 'FF1B365D',
  white: 'FFFFFFFF',
  zebra: 'FFF8F9FA',
  grid: 'FFE0E0E0',
  ink: 'FF1F2937',
  muted: 'FF6B7280',
  green: { fill: 'FFD5E8D4', font: 'FF1E4620' },
  yellow: { fill: 'FFFFF2CC', font: 'FF7F6000' },
  red: { fill: 'FFF8CECC', font: 'FF8B0000' },
};

const THIN = { style: 'thin', color: { argb: C.grid } };
const ALL_BORDERS = { top: THIN, left: THIN, bottom: THIN, right: THIN };

const HEADER_ROW_HEIGHT = 28;
const DATA_ROW_HEIGHT = 22;
const MIN_COL_WIDTH = 14;
const MAX_COL_WIDTH = 60;

// Maps a status/boolean-ish string to a badge palette. Central so every module
// colours "good/pending/bad" states identically.
//   green  → Redeemed / Claimed / Resolved / YES / Completed
//   yellow → Active / Pending / Open / Unclaimed / NO
//   red    → Cancelled / Expired / Missing / Void
function badgePalette(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  if (!v) return null;
  if (['redeemed', 'claimed', 'resolved', 'yes', 'completed', 'issued'].includes(v)) return C.green;
  if (['active', 'pending', 'open', 'unclaimed', 'no', 'handed to security'].includes(v)) return C.yellow;
  if (['cancelled', 'canceled', 'expired', 'missing', 'void', 'lost'].includes(v)) return C.red;
  return null;
}

function createWorkbook() {
  const wb = new ExcelJS.Workbook();
  wb.creator = SYSTEM_NAME;
  wb.created = new Date();
  return wb;
}

/**
 * Fills a worksheet with a styled data table.
 * @param ws exceljs worksheet
 * @param columns [{ header, key, width?, align?, type?, badge? }]
 *   type: 'text' | 'number' | 'date' | 'datetime'  (default 'text')
 *   align: 'left' | 'center' | 'right'
 *   badge: true to colour the cell via badgePalette(value)
 * @param rows array of plain objects keyed by column.key
 */
function writeDataTable(ws, columns, rows) {
  // Header
  const header = ws.addRow(columns.map((c) => c.header));
  header.height = HEADER_ROW_HEIGHT;
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.navy } };
    cell.font = { bold: true, color: { argb: C.white }, size: 11 };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = ALL_BORDERS;
  });

  // Data rows
  rows.forEach((row, i) => {
    const values = columns.map((c) => {
      const raw = row[c.key];
      if (raw == null || raw === '') return c.type === 'number' ? null : '';
      if (c.type === 'number') return Number(raw);
      if (c.type === 'date' || c.type === 'datetime') {
        const d = raw instanceof Date ? raw : new Date(raw);
        return isNaN(d.getTime()) ? String(raw) : d;
      }
      return String(raw);
    });
    const r = ws.addRow(values);
    r.height = DATA_ROW_HEIGHT;
    const zebra = i % 2 === 1;
    r.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      const col = columns[colNumber - 1];
      cell.border = ALL_BORDERS;
      cell.alignment = { vertical: 'middle', horizontal: col.align || 'left' };
      if (col.type === 'date') cell.numFmt = 'yyyy-mm-dd';
      if (col.type === 'datetime') cell.numFmt = 'yyyy-mm-dd hh:mm';

      const badge = col.badge ? badgePalette(cell.value) : null;
      if (badge) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: badge.fill } };
        cell.font = { bold: true, color: { argb: badge.font } };
      } else {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebra ? C.zebra : C.white } };
        cell.font = { color: { argb: C.ink } };
      }
    });
  });

  // Auto-fit widths: longest of header / any cell, + padding, clamped.
  columns.forEach((col, idx) => {
    let max = col.header.length;
    for (const row of rows) {
      const raw = row[col.key];
      if (raw == null) continue;
      let text;
      if (col.type === 'date') text = '0000-00-00';
      else if (col.type === 'datetime') text = '0000-00-00 00:00';
      else text = String(raw);
      if (text.length > max) max = text.length;
    }
    ws.getColumn(idx + 1).width = Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, max + 2));
  });

  // Freeze the header so it stays visible when scrolling a long log.
  ws.views = [{ state: 'frozen', ySplit: 1 }];
}

/**
 * Builds the "Summary" worksheet: the report metadata block, a KPI list, and
 * (optionally) a small breakdown table.
 * @param sections { title, kpis: [{label, value}], breakdown?: { heading, columns:[..], rows:[..] } }
 */
function writeSummarySheet(ws, { title, generatedOn, kpis, breakdown }) {
  ws.getColumn(1).width = 34;
  ws.getColumn(2).width = 26;
  ws.getColumn(3).width = 20;
  ws.getColumn(4).width = 20;

  // Title banner
  ws.mergeCells('A1:D1');
  const banner = ws.getCell('A1');
  banner.value = SYSTEM_NAME;
  banner.font = { bold: true, size: 18, color: { argb: C.white } };
  banner.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  banner.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.navy } };
  ws.getRow(1).height = 34;

  // Metadata block
  const meta = [
    ['Export Title', title],
    ['Generated On', generatedOn],
  ];
  meta.forEach(([k, v], i) => {
    const rowNum = 2 + i;
    const kc = ws.getCell(`A${rowNum}`);
    const vc = ws.getCell(`B${rowNum}`);
    kc.value = k;
    kc.font = { bold: true, color: { argb: C.muted } };
    vc.value = v;
    vc.font = { color: { argb: C.ink } };
    ws.mergeCells(`B${rowNum}:D${rowNum}`);
  });

  // KPI section
  let row = 2 + meta.length + 1;
  const kpiHead = ws.getCell(`A${row}`);
  kpiHead.value = 'Key Figures';
  kpiHead.font = { bold: true, size: 12, color: { argb: C.navy } };
  row += 1;
  kpis.forEach((k) => {
    const kc = ws.getCell(`A${row}`);
    const vc = ws.getCell(`B${row}`);
    kc.value = k.label;
    kc.font = { color: { argb: C.ink } };
    kc.border = { bottom: THIN };
    vc.value = k.value;
    vc.font = { bold: true, color: { argb: C.navy } };
    vc.alignment = { horizontal: 'left' };
    vc.border = { bottom: THIN };
    row += 1;
  });

  // Optional breakdown table
  if (breakdown && breakdown.rows.length) {
    row += 1;
    const bh = ws.getCell(`A${row}`);
    bh.value = breakdown.heading;
    bh.font = { bold: true, size: 12, color: { argb: C.navy } };
    row += 1;
    const headRow = ws.getRow(row);
    breakdown.columns.forEach((c, i) => {
      const cell = headRow.getCell(i + 1);
      cell.value = c.header;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.navy } };
      cell.font = { bold: true, color: { argb: C.white } };
      cell.alignment = { horizontal: 'center' };
      cell.border = ALL_BORDERS;
    });
    headRow.height = 22;
    row += 1;
    breakdown.rows.forEach((br, i) => {
      const r = ws.getRow(row);
      breakdown.columns.forEach((c, ci) => {
        const cell = r.getCell(ci + 1);
        cell.value = br[c.key];
        cell.alignment = { horizontal: ci === 0 ? 'left' : 'center' };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: i % 2 ? C.zebra : C.white } };
        cell.border = ALL_BORDERS;
        cell.font = { color: { argb: C.ink } };
      });
      r.height = 20;
      row += 1;
    });
  }
}

// ---- Module: Meal Vouchers --------------------------------------------------

const VOUCHER_COLUMNS = [
  { header: 'Voucher ID', key: 'id', align: 'center' },
  { header: 'Accreditation No.', key: 'accreditationNumber', align: 'center' },
  { header: 'Email', key: 'email', align: 'left' },
  { header: 'Location', key: 'locationName', align: 'left' },
  { header: 'Location Type', key: 'locationType', align: 'center' },
  { header: 'Meal Type', key: 'mealType', align: 'center' },
  { header: 'Date', key: 'date', align: 'center', type: 'date' },
  { header: 'Status', key: 'status', align: 'center', badge: true },
  { header: 'Issued At', key: 'issuedAt', align: 'center', type: 'datetime' },
  { header: 'Redeemed At', key: 'redeemedAt', align: 'center', type: 'datetime' },
];

function voucherSummary(vouchers, generatedOn) {
  const total = vouchers.length;
  const by = (s) => vouchers.filter((v) => v.status === s).length;
  const redeemed = by('Redeemed');
  const pending = by('Pending');
  const expired = by('Expired');
  const rate = total ? `${Math.round((redeemed / total) * 100)}%` : '0%';

  // Daily generated vs redeemed, keyed on the voucher's meal date.
  const days = new Map();
  for (const v of vouchers) {
    const d = v.date || (v.issuedAt ? String(v.issuedAt).slice(0, 10) : '');
    if (!d) continue;
    if (!days.has(d)) days.set(d, { date: d, generated: 0, redeemed: 0 });
    const row = days.get(d);
    row.generated += 1;
    if (v.status === 'Redeemed') row.redeemed += 1;
  }
  const breakdownRows = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));

  return {
    title: 'Meal Vouchers Export',
    generatedOn,
    kpis: [
      { label: 'Total Vouchers Generated', value: total },
      { label: 'Redeemed', value: redeemed },
      { label: 'Active (Pending)', value: pending },
      { label: 'Expired', value: expired },
      { label: 'Redemption Rate', value: rate },
    ],
    breakdown: {
      heading: 'Daily Vouchers — Generated vs Redeemed',
      columns: [
        { header: 'Date', key: 'date' },
        { header: 'Generated', key: 'generated' },
        { header: 'Redeemed', key: 'redeemed' },
      ],
      rows: breakdownRows,
    },
  };
}

/**
 * Builds the Meal Vouchers workbook. Vouchers are the Media Hub voucher records
 * ({ id, email, accreditationNumber, locationName, locationType, mealType,
 * date, status, issuedAt, redeemedAt }).
 */
function buildVoucherWorkbook(vouchers, { generatedOn } = {}) {
  const when = generatedOn || new Date().toISOString();
  const wb = createWorkbook();
  writeSummarySheet(wb.addWorksheet('Summary'), voucherSummary(vouchers, when));

  const dataRows = vouchers.map((v) => ({
    ...v,
    redeemedAt: v.redeemedAt || '',
  }));
  writeDataTable(wb.addWorksheet('Meal Vouchers'), VOUCHER_COLUMNS, dataRows);
  return wb;
}

module.exports = {
  SYSTEM_NAME,
  createWorkbook,
  writeDataTable,
  writeSummarySheet,
  badgePalette,
  buildVoucherWorkbook,
};
