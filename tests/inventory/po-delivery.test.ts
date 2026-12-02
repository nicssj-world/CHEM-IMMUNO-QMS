import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryKey, deliveryFilename, deliveryMime } from '../../src/lib/po-delivery-server';
import { DELIVERY_LIMIT } from '../../src/lib/po-delivery';
const id='7fbc6240-21ab-4ef8-a0cf-d7267b3f8f73';
test('delivery filenames preserve Thai names and reject path traversal or non-Excel files',()=>{
  const filename='ใบส่งของ 001.xlsx';
  const key=deliveryKey(filename,id);
  assert.ok(key);
  assert.equal(deliveryFilename(key),filename);
  assert.equal(deliveryKey('../file.xlsx',id),null);
  assert.equal(deliveryKey('file.exe',id),null);
  assert.equal(deliveryFilename('../'+key),null);
  assert.equal(deliveryKey('a'.repeat(151)+'.xlsx',id),null);
});
test('delivery files check extension, size and basic Excel file signatures',()=>{
  assert.equal(deliveryMime('a.xlsx',new Uint8Array([80,75,3,4])),'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(deliveryMime('a.xls',new Uint8Array([208,207,17,224,161,177,26,225])),'application/vnd.ms-excel');
  assert.equal(deliveryMime('a.xlsx',new Uint8Array([1,2,3])),null);
  assert.equal(deliveryMime('a.xlsm',new Uint8Array([80,75,3,4])),null);
  assert.equal(deliveryMime('a.xlsx',new Uint8Array(DELIVERY_LIMIT+1)),null);
});
