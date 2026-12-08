import { formatToDDMMYYYY } from '@/utils/dateTimeFormatters';

export const BRAND_CSV_TITLE = 'DHARANI COTTON MILLS';

export function escapeCsvCell(val: string | number | null | undefined): string {
  if (val === undefined || val === null) return '""';
  return `"${String(val).replace(/"/g, '""')}"`;
}

function escapeXml(val: string | number | null | undefined): string {
  if (val === undefined || val === null) return '';
  return String(val)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface BrandedCsvOptions {
  reportTitle: string;
  dateFrom?: string;
  dateTo?: string;
  filterSummary?: string;
  headers: string[];
  rows: Array<Array<string | number | null | undefined>>;
  rawPreformattedRows?: boolean;
  companyName?: string;
}

function resolveBrandingMeta(options: BrandedCsvOptions) {
  const { reportTitle, dateFrom, dateTo, filterSummary, companyName } = options;
  const trimmedCompany = (companyName || '').trim().toUpperCase();
  const firmTitle = trimmedCompany.includes('DHARANI COTTON') ? trimmedCompany : BRAND_CSV_TITLE;
  const fromLabel = dateFrom ? (formatToDDMMYYYY(dateFrom) || dateFrom) : 'Start';
  const toLabel = dateTo ? (formatToDDMMYYYY(dateTo) || dateTo) : 'End';
  const suffix = filterSummary ? ` (${filterSummary})` : '';
  const subTitle = `${reportTitle} from ${fromLabel} to ${toLabel}${suffix}`;
  return { firmTitle, subTitle, fromLabel, toLabel };
}

/**
 * Generates an Excel 2003 SpreadsheetML (.xls) workbook with merged centered
 * big/bold "DHARANI COTTON MILLS" branding, centered date-range header,
 * styled column headers, auto-sized columns, and clean Excel opening support.
 */
export function buildBrandedReportExcel(options: BrandedCsvOptions): string {
  const { reportTitle, headers, rows } = options;
  const { firmTitle, subTitle } = resolveBrandingMeta(options);
  const colCount = Math.max(headers.length, 1);
  const mergeAcross = colCount - 1;
  const safeSheetName = (reportTitle || 'Report').replace(/[:\\/?*[\]]/g, ' ').trim().slice(0, 31) || 'Report';

  // Compute readable column widths in points based on header and sample cell lengths
  const colWidths = headers.map((h, colIdx) => {
    let maxLen = String(h || '').length;
    for (let i = 0; i < Math.min(rows.length, 100); i++) {
      const cellLen = String(rows[i]?.[colIdx] ?? '').length;
      if (cellLen > maxLen) maxLen = cellLen;
    }
    const widthPts = Math.min(34, Math.max(12, maxLen + 4)) * 6.2;
    return `      <Column ss:AutoFitWidth="1" ss:Width="${widthPts.toFixed(1)}"/>`;
  });

  const headerCells = headers
    .map((h) => `        <Cell ss:StyleID="sTableHeader"><Data ss:Type="String">${escapeXml(h)}</Data></Cell>`)
    .join('\r\n');

  const dataRowsXml = rows
    .map((row) => {
      const cells = headers.map((_, idx) => {
        const val = row[idx];
        if (typeof val === 'number' && Number.isFinite(val)) {
          return `        <Cell ss:StyleID="sCellNum"><Data ss:Type="Number">${val}</Data></Cell>`;
        }
        return `        <Cell ss:StyleID="sCellText"><Data ss:Type="String">${escapeXml(val ?? '')}</Data></Cell>`;
      });
      return `      <Row ss:Height="20">\r\n${cells.join('\r\n')}\r\n      </Row>`;
    })
    .join('\r\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<?mso-application progid="Excel.Sheet"?>',
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"',
    '  xmlns:o="urn:schemas-microsoft-com:office:office"',
    '  xmlns:x="urn:schemas-microsoft-com:office:excel"',
    '  xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
    '  <Styles>',
    '    <Style ss:ID="Default" ss:Name="Normal">',
    '      <Alignment ss:Vertical="Center"/>',
    '      <Font ss:FontName="Calibri" ss:Size="10" ss:Color="#0F172A"/>',
    '    </Style>',
    '    <Style ss:ID="sBrandTitle">',
    '      <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>',
    '      <Font ss:FontName="Calibri" ss:Size="18" ss:Bold="1" ss:Color="#0F172A"/>',
    '      <Interior ss:Color="#F1F5F9" ss:Pattern="Solid"/>',
    '      <Borders>',
    '        <Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="2" ss:Color="#1E293B"/>',
    '        <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/>',
    '      </Borders>',
    '    </Style>',
    '    <Style ss:ID="sReportSubTitle">',
    '      <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>',
    '      <Font ss:FontName="Calibri" ss:Size="12" ss:Bold="1" ss:Color="#334155"/>',
    '      <Interior ss:Color="#F8FAFC" ss:Pattern="Solid"/>',
    '      <Borders>',
    '        <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="2" ss:Color="#1E293B"/>',
    '      </Borders>',
    '    </Style>',
    '    <Style ss:ID="sTableHeader">',
    '      <Alignment ss:Horizontal="Center" ss:Vertical="Center" ss:WrapText="1"/>',
    '      <Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#FFFFFF"/>',
    '      <Interior ss:Color="#1E293B" ss:Pattern="Solid"/>',
    '      <Borders>',
    '        <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#0F172A"/>',
    '        <Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#334155"/>',
    '        <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#334155"/>',
    '        <Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#0F172A"/>',
    '      </Borders>',
    '    </Style>',
    '    <Style ss:ID="sCellText">',
    '      <Alignment ss:Horizontal="Left" ss:Vertical="Center"/>',
    '      <Font ss:FontName="Calibri" ss:Size="10" ss:Color="#0F172A"/>',
    '      <Borders>',
    '        <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>',
    '        <Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>',
    '        <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>',
    '      </Borders>',
    '    </Style>',
    '    <Style ss:ID="sCellNum">',
    '      <Alignment ss:Horizontal="Right" ss:Vertical="Center"/>',
    '      <Font ss:FontName="Calibri" ss:Size="10" ss:Color="#0F172A"/>',
    '      <Borders>',
    '        <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>',
    '        <Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>',
    '        <Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/>',
    '      </Borders>',
    '    </Style>',
    '  </Styles>',
    `  <Worksheet ss:Name="${escapeXml(safeSheetName)}">`,
    `    <Table ss:ExpandedColumnCount="${colCount}">`,
    ...colWidths,
    '      <Row ss:Height="34">',
    `        <Cell ss:MergeAcross="${mergeAcross}" ss:StyleID="sBrandTitle"><Data ss:Type="String">${escapeXml(firmTitle)}</Data></Cell>`,
    '      </Row>',
    '      <Row ss:Height="24">',
    `        <Cell ss:MergeAcross="${mergeAcross}" ss:StyleID="sReportSubTitle"><Data ss:Type="String">${escapeXml(subTitle)}</Data></Cell>`,
    '      </Row>',
    '      <Row ss:Height="10"/>',
    '      <Row ss:Height="26">',
    headerCells,
    '      </Row>',
    dataRowsXml,
    '    </Table>',
    '  </Worksheet>',
    '</Workbook>',
  ].join('\r\n');
}

/**
 * Generates a UTF-8 BOM CSV document with center-aligned column placement
 * for "DHARANI COTTON MILLS" on row 1 and "<Report> from DD-MM-YYYY to DD-MM-YYYY" on row 2.
 */
export function buildBrandedReportCsv(options: BrandedCsvOptions): string {
  const { headers, rows, rawPreformattedRows = false } = options;
  const { firmTitle, subTitle } = resolveBrandingMeta(options);

  const centerCol = Math.max(0, Math.floor((headers.length - 1) / 2));
  const padPrefix = ','.repeat(centerCol);

  const bodyLines = rows.map((row) =>
    rawPreformattedRows ? row.join(',') : row.map(escapeCsvCell).join(',')
  );

  return (
    '\uFEFF' +
    [
      `${padPrefix}${escapeCsvCell(firmTitle)}`,
      `${padPrefix}${escapeCsvCell(subTitle)}`,
      '',
      headers.map(escapeCsvCell).join(','),
      ...bodyLines,
    ].join('\r\n')
  );
}

export function triggerExcelDownload(xmlContent: string, filename: string): void {
  const blob = new Blob([xmlContent], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename.endsWith('.xls') ? filename : `${filename}.xls`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function triggerCsvDownload(csvContent: string, filename: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename.endsWith('.csv') ? filename : `${filename}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
