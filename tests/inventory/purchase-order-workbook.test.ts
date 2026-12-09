import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { buildPurchaseOrderWorkbook } from '../../src/lib/purchase-order-workbook';
import { purchaseOrderFilename } from '../../src/lib/purchase-orders';
import type { OrderLine } from '../../src/lib/purchase-order-data';

test('purchase order workbook round-trips saved values, formatting and plain text', async () => {
  const header = {
    po_number: 'PO-2569-0001', confirmed_at: '2026-12-01T10:00:00Z',
    created_by_name: 'ชื่อผู้สร้าง', signer_name_snapshot: 'ชื่อผู้สั่งซื้อ',
    template_name_snapshot: '=1+1',
  };
  const line: OrderLine = {
    id: '1', product_id: 'p1', warehouse_id: 1, display_order: 1, order_quantity: '2.375',
    product_code_snapshot: '=1+1', product_name_snapshot: 'น้ำยาทดสอบ'.repeat(20),
    packing_snapshot: 'ขนาดบรรจุบรรทัดแรก\nบรรทัดที่สอง',
    unit_snapshot: 'pack', issued_30d_snapshot: '1.125', stock_balance_snapshot: '0.5', rop_snapshot: null,
  };
  const input = [line, { ...line, id: '2', order_quantity: 0 }, { ...line, id: '3', order_quantity: 6, rop_snapshot: '1.25' }];
  const saved = structuredClone(input);
  const bytes = await buildPurchaseOrderWorkbook(header, input);
  const result = new ExcelJS.Workbook();
  await result.xlsx.load(bytes);
  const sheet = result.getWorksheet('ใบสั่งซื้อ')!;
  assert.equal(purchaseOrderFilename(header.po_number), 'ใบสั่งซื้อ-PO-2569-0001.xlsx');
  assert.equal(sheet.getCell('A6').value, 'ผู้สั่งซื้อ: ชื่อผู้สั่งซื้อ');
  assert.equal(sheet.getCell('A7').type, ExcelJS.ValueType.String);
  assert.equal(sheet.rowCount, 11);
  assert.deepEqual(sheet.getRow(10).values, [, 1, `=1+1 · ${line.product_name_snapshot}\nขนาดบรรจุ ${line.packing_snapshot}`, 1.125, 0.5, 'ยังไม่กำหนด', 2.375, 'แพ็ก']);
  assert.equal(sheet.getCell('B10').type, ExcelJS.ValueType.String);
  assert.equal(sheet.getCell('B10').alignment.wrapText, true);
  assert.equal(sheet.getCell('E11').value, 1.25);
  assert.equal(sheet.getCell('A11').value, 2);
  for (const cell of ['F9', 'F10', 'F11']) {
    assert.deepEqual(sheet.getCell(cell).fill, { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF4CC' } });
    assert.equal(sheet.getCell(cell).font.bold, true);
  }
  assert.equal(sheet.pageSetup.printArea, 'A1:G11');
  assert.equal(sheet.pageSetup.printTitlesRow, '9:9');
  assert.equal(sheet.views[0].state, 'frozen');
  assert.equal(sheet.getImages().length, 0);
  assert.deepEqual(input, saved);
});
