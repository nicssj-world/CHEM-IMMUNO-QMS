import ExcelJS from 'exceljs';
import { formatDateBE } from './format';
import type { OrderDocumentHeader, OrderLine } from './purchase-order-data';
import { printableLines, ropText } from './purchase-orders';
import { unitLabel } from './units';

type WorkbookHeader = Pick<OrderDocumentHeader, 'po_number' | 'confirmed_at' | 'created_by_name' | 'signer_name_snapshot' | 'template_name_snapshot'>;

export async function buildPurchaseOrderWorkbook(header: WorkbookHeader, lines: readonly OrderLine[]) {
  const workbook = new ExcelJS.Workbook();
  const headerRow = 9;
  const sheet = workbook.addWorksheet('ใบสั่งซื้อ', {
    views: [{ state: 'frozen', ySplit: headerRow }],
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  sheet.columns = [10, 58, 20, 17, 24, 17, 15].map(width => ({ width }));
  const metadata = [
    'กลุ่มงานเทคนิคการแพทย์ โรงพยาบาลชลบุรี',
    'งานเคมีคลินิกและภูมิคุ้มกันวิทยา',
    'ใบสั่งซื้อน้ำยา',
    `เลขที่ใบสั่งซื้อ: ${header.po_number ?? '—'}`,
    `วันที่สั่งซื้อ: ${formatDateBE(header.confirmed_at)}`,
    `ผู้สั่งซื้อ: ${header.signer_name_snapshot ?? header.created_by_name}`,
    `Template: ${header.template_name_snapshot ?? '—'}`,
  ];
  metadata.forEach((value, i) => {
    const row = i + 1;
    sheet.mergeCells(row, 1, row, 7);
    const cell = sheet.getCell(row, 1);
    cell.value = value;
    cell.font = { size: row === 3 ? 16 : 12, bold: row <= 3 };
    cell.alignment = { vertical: 'middle', wrapText: true };
    sheet.getRow(row).height = Math.max(row === 3 ? 28 : 21, 18 * Math.ceil(value.length / 100));
  });
  sheet.getRow(headerRow).values = ['ลำดับ', 'รายการน้ำยา', 'ยอดเบิก 30 วัน', 'ยอดคงเหลือ', 'จำนวนขั้นต่ำ (ROP)', 'ยอดสั่งซื้อ', 'หน่วยนับ'];
  sheet.getRow(headerRow).height = 25;
  const numeric = (value: number | string | null) => value === null ? null : Number(value);
  printableLines(lines).forEach((line, index) => {
    const product = [line.product_code_snapshot, line.product_name_snapshot].filter(Boolean).join(' · ');
    const reagent = [product, line.packing_snapshot && `ขนาดบรรจุ ${line.packing_snapshot}`].filter(Boolean).join('\n');
    const row = sheet.addRow([index + 1, reagent, numeric(line.issued_30d_snapshot), numeric(line.stock_balance_snapshot),
      numeric(line.rop_snapshot) ?? ropText(null), numeric(line.order_quantity), unitLabel(line.unit_snapshot)]);
    const textLines = reagent.split('\n').reduce((total, part) => total + Math.max(1, Math.ceil(part.length / 48)), 0);
    row.height = Math.min(409, Math.max(22, 16 * textLines + 6));
  });
  for (let row = headerRow; row <= sheet.rowCount; row++) {
    for (let col = 1; col <= 7; col++) {
      const cell = sheet.getCell(row, col);
      cell.font = { size: 12, bold: row === headerRow || col === 6 };
      cell.alignment = { vertical: 'middle', horizontal: col === 2 || col === 7 ? 'left' : 'right', wrapText: true };
      if (row > headerRow && col >= 3 && col <= 6) cell.numFmt = '#,##0.###';
      if (row === headerRow || col === 6) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: col === 6 ? 'FFFFF4CC' : 'FFEFF4F6' } };
      }
      const edge = { style: 'thin' as const, color: { argb: 'FFCCDCE2' } };
      cell.border = { top: edge, bottom: edge, left: edge, right: edge };
    }
  }
  sheet.pageSetup.printArea = `A1:G${sheet.rowCount}`;
  sheet.pageSetup.printTitlesRow = `${headerRow}:${headerRow}`;
  // ExcelJS returns a Node buffer here, but its declaration only exposes byteLength.
  const bytes = await workbook.xlsx.writeBuffer() as unknown as Uint8Array;
  return Uint8Array.from(bytes).buffer;
}
