// ============================================================
// AeroFleet - Excel export framework (Feature A3, $10,000 development plan)
//
// One reusable helper rather than a bespoke export handler per panel: an
// existing GET endpoint calls respondWithExport() with the SAME rows it was
// about to send as JSON, and it either streams an .xlsx and returns true (the
// route should then skip its normal res.json()), or returns false (no
// ?export=xlsx was requested, fall through to normal JSON).
//
// This deliberately reuses the calling route's own data-fetching and
// requireRole gate rather than duplicating either - the engineering rule from
// the plan ("exports must respect role permissions... export generation runs
// through the same role checks as the panel itself") is satisfied by
// construction, not by a second permission check someone could forget to add.
// ============================================================

const ExcelJS = require('exceljs');

const BRAND_HEADER_FILL = 'FF0F172A'; // matches --bg-main from the live UI
const BRAND_HEADER_FONT = 'FFFFFFFF';

async function buildExportWorkbook({ panelName, filters, columns, rows }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'AeroFleet';
  wb.created = new Date();

  const sheetName = panelName.replace(/[\\/*?:[\]]/g, '').slice(0, 31) || 'Export';
  const sheet = wb.addWorksheet(sheetName);

  const filterEntries = Object.entries(filters || {}).filter(([, v]) => v !== undefined && v !== '');
  const filterText = filterEntries.length
    ? 'Filters: ' + filterEntries.map(([k, v]) => `${k}=${v}`).join(', ')
    : 'Filters: none';
  const generatedAt = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

  const colCount = Math.max(columns.length, 1);
  sheet.mergeCells(1, 1, 1, colCount);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = `AeroFleet - ${panelName} - Generated ${generatedAt} - ${filterText}`;
  titleCell.font = { bold: true, size: 12 };
  sheet.addRow([]);

  const headerRowIdx = 3;
  const headerRow = sheet.getRow(headerRowIdx);
  columns.forEach((c, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = c.header;
    cell.font = { bold: true, color: { argb: BRAND_HEADER_FONT } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND_HEADER_FILL } };
  });
  headerRow.commit();

  for (const row of rows) {
    const values = columns.map(c => {
      const v = typeof c.value === 'function' ? c.value(row) : row[c.key];
      if (v === undefined || v === null) return c.type === 'number' ? null : '';
      return v;
    });
    const excelRow = sheet.addRow(values);
    columns.forEach((c, i) => {
      if (c.type === 'number') excelRow.getCell(i + 1).numFmt = c.numFmt || '0.##';
      if (c.type === 'date') excelRow.getCell(i + 1).numFmt = 'yyyy-mm-dd';
    });
  }

  sheet.autoFilter = {
    from: { row: headerRowIdx, column: 1 },
    to: { row: headerRowIdx, column: colCount },
  };
  columns.forEach((c, i) => {
    sheet.getColumn(i + 1).width = c.width || 20;
  });

  return wb;
}

// Returns true if it handled the request (caller should return immediately
// without also sending JSON). Returns false if no export was requested.
async function respondWithExport(req, res, rows, exportConfig) {
  if (req.query.export !== 'xlsx') return false;

  const filters = { ...req.query };
  delete filters.export;

  const wb = await buildExportWorkbook({
    panelName: exportConfig.panelName,
    filters,
    columns: exportConfig.columns,
    rows,
  });

  const filenameSafe = exportConfig.panelName.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const filename = `${filenameSafe}-${new Date().toISOString().slice(0, 10)}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
  return true;
}

module.exports = { buildExportWorkbook, respondWithExport };
