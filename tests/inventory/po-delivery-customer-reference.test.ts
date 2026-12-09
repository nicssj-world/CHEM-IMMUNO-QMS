import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseSupplierBillTable } from '../../src/lib/supplier-bill-import';

const headers = ['Bill No.', 'Bill Date', 'Customer PO', 'RDTH Code',
  'Material No.', 'Description', 'Lot', 'Exp. Date', 'Qty'];
const action = readFileSync('src/app/actions/receiving-excel-import.ts', 'utf8');

test('linked delivery uses selected order identity, not supplier Customer PO', () => {
  for (const reference of ['5347191335', 'PO-2569-0002', 'PO-2569-0001', '']) {
    const result = parseSupplierBillTable([headers,
      ['B-1', '2026-12-09', reference, 'REF1', 'MAT1', 'Reagent', 'L1', '2027-12-31', 2]]);
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.bill.poNumber, reference);
  }
  // Regression contract for the server action: the parsed reference must never
  // be used to compare against the selected order; the RPC still owns the link.
  assert.doesNotMatch(action, /bill\.poNumber[\s\S]{0,160}!==\s*source\.poNumber/);
  assert.doesNotMatch(action, /เลข Customer PO ในไฟล์ไม่ตรงกับ/);
  assert.match(action, /poNumber: source\?\.poNumber \?\? bill\.poNumber/);
  assert.match(action, /rpc\('ci_po_claim_delivery',\{p_po:source\.orderId,p_key:source\.key/);
  assert.match(action, /row\.customerPo\.trim\(\)\.toLowerCase\(\)==='consignment'/);
});

test('supplier Bill validation remains strict for invalid quantities and LOT data', () => {
  for (const [lot, expiry, quantity] of [['', '2027-12-31', 2], ['L1', 'bad', 2], ['L1', '2027-12-31', 0]]) {
    const result = parseSupplierBillTable([headers,
      ['B-1', '2026-12-09', '5347191335', 'REF1', 'MAT1', 'Reagent', lot, expiry, quantity]]);
    assert.equal(result.ok, false);
  }
});
