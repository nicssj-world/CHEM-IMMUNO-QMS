import test from 'node:test';
import assert from 'node:assert/strict';
import { notificationHref,type NotificationItem } from '../../src/lib/notifications';
const item:NotificationItem={id:'1',kind:'po_delivery_uploaded',poId:'po',poNumber:'PO-1',fileKey:'key',filename:'bill.xlsx',actorName:'ผู้แทน',createdAt:'2026-12-02T00:00:00Z',readAt:null,status:'pending',invoiceId:null,draftId:null};
test('notification navigation follows current receiving state, not the original upload event',()=>{
  assert.equal(notificationHref(item),'/receive?po=po&delivery=key');
  assert.equal(notificationHref({...item,status:'draft',draftId:'d'}),'/receive?draft=d');
  assert.equal(notificationHref({...item,status:'draft'}),'/purchase-orders/po');
  assert.equal(notificationHref({...item,status:'partial',invoiceId:'i'}),'/receive?invoice=i');
  assert.equal(notificationHref({...item,status:'received',invoiceId:'i'}),'/receive?invoice=i');
  assert.equal(notificationHref({...item,status:'cancelled',invoiceId:'i'}),'/purchase-orders/po');
  assert.equal(notificationHref({...item,filename:'bill.xls'}),'/purchase-orders/po');
});
