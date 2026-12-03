import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeIssueLine, matchesPickingQuery, firstIssueFefoLot, validateIssueCart, latestIssueDraft, type IssueCartLine } from '../../src/lib/issue-cart';

const lot:IssueCartLine={
 product_id:'p1',product_code:'CHE-001',product_name:'Cobas Reagent',
 warehouse_id:1,lot_id:'lot-a',lot_number:'LOT-A',
 location_id:'fridge-1',location_code:'REFRIGERATOR-A',
 expiry_date:'2026-12-31',quantity:2,balance:10,override_reason:''
};
test('batch scanning same LOT/location consolidates quantities',()=>{
 const rows=mergeIssueLine([lot],{...lot,quantity:3});
 assert.equal(rows.length,1);
 assert.equal(rows[0].quantity,5);
});
test('same LOT different location remains separate',()=>{
 const rows=mergeIssueLine([lot],{...lot,location_id:'fridge-2',quantity:2});
 assert.equal(rows.length,2);
});
test('batch scan refuses aggregated amount exceeding real candidate balance',()=>{
 assert.throws(()=>mergeIssueLine([lot],{...lot,quantity:9}),/เกินยอดคงเหลือ/);
});
test('search is realtime, case insensitive and includes checked row irrespective of UI state',()=>{
 assert.equal(matchesPickingQuery(lot,'cobas'),true);
 assert.equal(matchesPickingQuery(lot,'CHE-001'),true);
 assert.equal(matchesPickingQuery(lot,'lot-a'),true);
 assert.equal(matchesPickingQuery(lot,'missing'),false);
});
test('quantity must be positive integer',()=>{
 assert.throws(()=>mergeIssueLine([],{...lot,quantity:0}),/จำนวนเต็ม/);
 assert.throws(()=>mergeIssueLine([],{...lot,quantity:1.5}),/จำนวนเต็ม/);
});

const today='2026-12-03';
const later={...lot,lot_id:'lot-b',lot_number:'LOT-B',expiry_date:'2027-02-28'};
test('FEFO ignores expired, unavailable and zero-balance lots with stable tie breaking',()=>{
 const earlier={...lot,lot_id:'old',expiry_date:'2026-11-30'};
 assert.equal(firstIssueFefoLot([later,earlier,{...lot,selectable:false},{...lot,balance:0}],today)?.lot_id,'lot-b');
 assert.equal(firstIssueFefoLot([{...lot,lot_id:'z'},lot],today)?.lot_id,'lot-a');
});
test('cart pinpoints only the invalid line using current rather than saved balance',()=>{
 const result=validateIssueCart([lot,{...later,quantity:7,override_reason:'reason'}],[lot,{...later,balance:3}],today);
 assert.equal(result[0].error,'');
 assert.equal(result[1].balance,3);
 assert.match(result[1].error,/เกินยอดคงเหลือ 4/);
});
test('non-FEFO reason is required only for selectable later lots',()=>{
 assert.equal(validateIssueCart([later],[lot,later],today)[0].needsReason,true);
 assert.match(validateIssueCart([later],[lot,later],today)[0].error,/LOT-A/);
 assert.equal(validateIssueCart([{...later,override_reason:'use later'}],[lot,later],today)[0].error,'');
 assert.equal(validateIssueCart([later],[{...lot,selectable:false},later],today)[0].error,'');
});
test('stale draft missing, expired or unavailable remains blocked with a specific message',()=>{
 assert.match(validateIssueCart([lot],[],today)[0].error,/ไม่พบยอด/);
 assert.match(validateIssueCart([lot],[{...lot,expiry_date:'2026-12-02'}],today)[0].error,/หมดอายุ/);
 assert.match(validateIssueCart([lot],[{...lot,selectable:false}],today)[0].error,/ไม่พร้อมเบิก/);
 assert.match(validateIssueCart([{...lot,quantity:0}],[lot],today)[0].error,/จำนวนเต็มบวก/);
 assert.match(validateIssueCart([lot,lot],[lot],today)[1].error,/ซ้ำ/);
});

test('draft restore chooses the more recent account draft and tolerates missing local data',()=>{
 const remote={lines:[lot],purpose:'Routine',clientKey:'remote',savedAt:'2026-12-03T07:00:00Z'};
 const local={...remote,clientKey:'local',savedAt:'2026-12-03T07:01:00Z'};
 assert.equal(latestIssueDraft(local,remote),local);
 assert.equal(latestIssueDraft({...local,savedAt:'2026-12-03T06:00:00Z'},remote),remote);
 assert.equal(latestIssueDraft(null,remote),remote);
 assert.equal(latestIssueDraft(null,null),null);
});
