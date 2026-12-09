import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { Client } from 'pg';

const root = new URL(process.env.CI_TEST_DATABASE_URL ?? '');
if (!['localhost', '127.0.0.1', '::1'].includes(root.hostname) || root.pathname !== '/postgres') throw Error('Disposable loopback /postgres required');
const db = `ci_zero_${process.pid}_${Date.now()}`;
const url = new URL(root); url.pathname = '/' + db;
const admin = '11111111-1111-4111-8111-111111111111', staff = '22222222-2222-4222-8222-222222222222', outsider = '33333333-3333-4333-8333-333333333333';
async function owner<T>(fn: (c: Client) => Promise<T>, target = url) { const c = new Client({ connectionString: target.toString() }); await c.connect(); try { return await fn(c); } finally { await c.end(); } }
async function actor<T>(user: string, fn: (c: Client) => Promise<T>) { return owner(async c => { await c.query('begin; set local role authenticated'); await c.query("select set_config('request.jwt.claim.sub',$1,true)", [user]); try { const r = await fn(c); await c.query('commit'); return r; } catch (e) { await c.query('rollback'); throw e; } }); }
const rpc = async <T = unknown>(user: string, name: string, values: unknown[], casts: string[]) => actor(user, async c => (await c.query<{r:T}>(`select public.${name}(${values.map((_, i) => `$${i+1}::${casts[i]}`).join(',')}) r`, values.map((v,i) => casts[i] === 'jsonb' ? JSON.stringify(v) : v))).rows[0].r);

test('zero-stock product counting preserves ledger, scope, authorization and old snapshots', { timeout: 180000 }, async t => {
  await owner(c => c.query(`create database ${db}`), root);
  try {
    await owner(async c => {
      await c.query(await readFile('tests/db/bootstrap.sql', 'utf8'));
      for (const f of (await readdir('supabase/migrations')).filter(f => f.endsWith('.sql') && !f.includes('ci_zero_stock_product_checks')).sort()) await c.query(await readFile(`supabase/migrations/${f}`, 'utf8'));
      await c.query('insert into auth.users(id) values ($1),($2),($3)', [admin, staff, outsider]);
      await c.query("insert into ci_user_profiles(user_id,ephis_id,display_name,active) values ($1,'za','Admin',true),($2,'zs','Staff',true),($3,'zo','Other',true)", [admin, staff, outsider]);
      await c.query("insert into ci_user_access(user_id,warehouse_id,role) values ($1,1,'admin'),($1,2,'admin'),($2,1,'staff')", [admin, staff]);
    });
    const location = await rpc<string>(admin, 'ci_create_location_v2', [{ warehouse_id:1, code:'ZERO-FRIDGE', name:'ตู้เย็น', location_type:'refrigerator' }], ['jsonb']);
    const other = await rpc<string>(admin, 'ci_create_location_v2', [{ warehouse_id:1, code:'ZERO-OTHER', name:'Other', location_type:'cabinet' }], ['jsonb']);
    const product = (name:string, wh=1) => rpc<string>(admin,'ci_create_product',[{warehouse_id:wh,product_type:'reagent',source_name:name,current_ref:'R-'+name,manufacturer_barcode:'B-'+name}],['jsonb']);
    const fresh=await product('Never received'), history=await product('Depleted'), positive=await product('Positive'), inactive=await product('Inactive zero'), imm=await product('Immuno zero',2);
    await owner(c=>c.query('update ci_products set active=false where id=$1',[inactive]));
    await owner(c=>c.query('update ci_products set default_location_id=$1 where id=any($2)',[location,[fresh,history,imm]]));
    const seed = async (p:string, lot:string, quantity:number, existing?:string) => owner(async c=>{
      const id=existing??(await c.query<{id:string}>("insert into ci_stock_lots(warehouse_id,product_id,lot_number,expiry_date) values (1,$1,$2,'2099-12-31') returning id",[p,lot])).rows[0].id;
      const tx=(await c.query<{id:string}>("insert into ci_stock_transactions(warehouse_id,kind,idempotency_key,request_hash,actor_id) values (1,'adjustment',$1,$1,$2) returning id",[randomUUID(),admin])).rows[0].id;
      await c.query('insert into ci_stock_movement_lines(transaction_id,warehouse_id,lot_id,location_id,quantity_delta) values ($1,1,$2,$3,$4)',[tx,id,location,quantity]); return id;
    });
    const oldLot=await seed(history,'OLD',3); await seed(history,'OLD',-3,oldLot); await seed(positive,'POS',10);
    const oldRound=await rpc<string>(admin,'ci_create_stock_count_round',[{client_key:randomUUID(),scope_type:'all',allow_parallel:true}],['jsonb']);
    await owner(c=>c.query('update ci_stock_count_lines set physical_quantity=snapshot_quantity,counted_at=now(),counted_by=$1',[admin]));
    await rpc(admin,'ci_finalize_stock_count_round',[oldRound],['uuid']);
    const oldDraft=await rpc<string>(admin,'ci_create_stock_count_round',[{client_key:randomUUID(),scope_type:'all',allow_parallel:true}],['jsonb']);
    const historySnapshot=()=>owner(async c=>(await c.query(`select jsonb_build_object(
      'lines',(select jsonb_agg(to_jsonb(l) order by id) from ci_stock_count_lines l),
      'counts',(select jsonb_agg(to_jsonb(c) order by id) from ci_stock_counts c),
      'rounds',(select jsonb_agg(to_jsonb(b) order by id) from ci_unified_stock_counts b)) saved`)).rows[0].saved);
    const oldEvidence=await historySnapshot();
    await owner(async c=>{ await c.query('begin'); try { await c.query(await readFile('supabase/migrations/20261201100000_ci_zero_stock_product_checks.sql','utf8')); await c.query('commit'); } catch(e) { await c.query('rollback'); throw e; } });
    await t.test('upgrading preserves every draft and approved round, line and scope without backfill',async()=>{
      assert.deepEqual(await historySnapshot(),oldEvidence); assert.equal((await owner(c=>c.query('select * from ci_stock_count_product_checks'))).rowCount,0);
      assert.notEqual(oldRound,oldDraft);
    });
    const ledger=()=>owner(async c=>(await c.query('select count(*)::int n,coalesce(sum(quantity_delta),0)::text s from ci_stock_movement_lines')).rows[0]);
    const create=(data:Record<string,unknown>={},user=admin)=>rpc<string>(user,'ci_create_stock_count_round',[{client_key:randomUUID(),scope_type:'all',allow_parallel:true,...data}],['jsonb']);
    const checks=(round:string)=>owner(async c=>(await c.query<{id:string;count_id:string;product_id:string;counted_at:string|null;physical_quantity:string|null;needs_recount:boolean;snapshot_quantity:string}>(`select p.* from ci_stock_count_product_checks p join ci_unified_stock_counts b on p.count_id in(b.che_count_id,b.imm_count_id) where b.id=$1 order by p.product_id`,[round])).rows);
    const save=(check:{id:string;count_id:string}, qty:number|null, lots:unknown[]=[], user=staff)=>rpc(user,'ci_set_stock_count_product_check',[check.count_id,check.id,qty!==null,qty,lots],['uuid','uuid','boolean','numeric','jsonb']);
    const finish=(round:string,user=admin)=>rpc<{status:string;already?:boolean;adjusted_lines?:number;partial?:boolean;recount_lines?:number}>(user,'ci_finalize_stock_count_round',[round],['uuid']);
    const found=(lot_number:string,quantity:number,location_id=location)=>({lot_number,quantity,location_id,expiry_date:'2099-12-31'});

    await t.test('new all/group/product/location scopes include one active zero product, no depleted LOTs; inactive positive stock stays countable',async()=>{
      const all=await create(); assert.deepEqual(new Set((await checks(all)).map(x=>x.product_id)),new Set([fresh,history,imm]));
      const n=await owner(async c=>(await c.query('select sum(p.total_lines)::int n from ci_stock_count_progress p join ci_unified_stock_counts b on p.count_id in(b.che_count_id,b.imm_count_id) where b.id=$1',[all])).rows[0].n); assert.equal(n,4);
      const che=await create({scope_type:'group',scope:{warehouse_id:1}}); assert.equal((await checks(che)).length,2);
      const byProduct=await create({scope_type:'products',scope:{product_ids:[fresh]}}); assert.equal((await checks(byProduct)).length,1);
      const byLocation=await create({scope_type:'locations',scope:{location_ids:[location]}}); assert.equal((await checks(byLocation)).length,3);
      await assert.rejects(create({scope_type:'locations',scope:{location_ids:[other]}}),/CI_COUNT_NO_STOCK/);
      const before=(await checks(all)).length; const later=await product('Later zero'); assert.equal((await checks(all)).length,before,'existing round snapshot never expands');
      await owner(c=>c.query('update ci_products set active=false where id=any($1)',[[later,positive]]));
      const inactiveRound=await create(); assert.equal(await owner(async c=>(await c.query('select count(*)::int n from ci_stock_count_lines l join ci_stock_lots lot on lot.id=l.lot_id join ci_unified_stock_counts b on l.count_id in(b.che_count_id,b.imm_count_id) where b.id=$1 and lot.product_id=$2',[inactiveRound,positive])).rows[0].n),1);
    });
    await t.test('checked zero creates no stock movement; uncounted zero stays null; partial finish and double approval safe',async()=>{
      const round=await create({scope_type:'group',scope:{warehouse_id:1}}); const rows=await checks(round); const before=await ledger();
      await save(rows[0],0); assert.equal((await checks(round)).find(x=>x.id===rows[1].id)!.physical_quantity,null);
      assert.deepEqual(await ledger(),before); const r=await finish(round); assert.equal(r.partial,true); assert.equal(r.adjusted_lines,0); assert.deepEqual(await ledger(),before);
      assert.equal((await finish(round)).already,true); await assert.rejects(save(rows[0],1,[found('BAD',1)]),/CI_COUNT_NOT_EDITABLE/);
    });
    await t.test('multiple found LOTs are saved/reopened as evidence; reuse old LOT and post only on finalization',async()=>{
      const round=await create({scope_type:'products',scope:{product_ids:[history]}}); const [check]=await checks(round); const before=await ledger();
      await save(check,3,[found('OLD',1),found('NEW',2)]); assert.deepEqual(await ledger(),before);
      assert.equal(await owner(async c=>(await c.query("select count(*)::int n from ci_stock_lots where product_id=$1 and lot_number='NEW'",[history])).rows[0].n),0,'no fabricated LOT on save');
      await save(check,null); assert.equal((await checks(round))[0].counted_at,null); await save(check,3,[found('OLD',1),found('NEW',2)]);
      const results=await Promise.all([finish(round),finish(round)]); assert.equal(results.filter(r=>r.already).length,1);
      assert.equal(Number((await ledger()).s),Number(before.s)+3);
      assert.equal(await owner(async c=>(await c.query('select count(*)::int n from ci_stock_lots where product_id=$1',[history])).rows[0].n),2);
    });
    await t.test('validation rejects missing details, totals, duplicate entries, expiry mismatch and unavailable location atomically',async()=>{
      const round=await create({scope_type:'products',scope:{product_ids:[fresh]}}); const [check]=await checks(round); const before=await ledger();
      for(const lots of [[],[found('',1)],[found('X',2)],[found('X',0.5),found('X',0.5)],[{...found('X',1),expiry_date:null}],[found('X',1,randomUUID())]]) await assert.rejects(save(check,1,lots),/CI_COUNT_FOUND_LOTS_INVALID|CI_LOCATION/);
      await save(check,1,[found('X',1)]); const existing=await seed(fresh,'X',1); await seed(fresh,'X',-1,existing);
      await assert.rejects(save(check,1,[{...found('X',1),expiry_date:'2098-01-01'}]),/CI_LOT_EXPIRY_CONFLICT/);
      assert.equal((await checks(round))[0].physical_quantity,'1.000'); assert.equal(Number((await ledger()).s),Number(before.s));
    });
    await t.test('receipt of previously unseen LOT requires recount before any adjustment and preserves received stock',async()=>{
      const round=await create({scope_type:'products',scope:{product_ids:[fresh]}}); const [check]=await checks(round);
      await save(check,2,[found('FOUND',2)]); await seed(fresh,'RECEIVED',5); const before=await ledger();
      assert.equal((await finish(round)).status,'recount'); assert.deepEqual(await ledger(),before); const reopened=(await checks(round))[0]; assert.equal(reopened.counted_at,null); assert.equal(reopened.needs_recount,true); assert.equal(Number(reopened.snapshot_quantity),5);
      await save(check,7,[found('RECEIVED',5),found('FOUND',2)]); assert.equal((await finish(round)).status,'approved'); assert.equal(Number((await ledger()).s),Number(before.s)+2);
    });
    await t.test('RPCs and RLS reject outsiders, staff cannot finish, legacy approval cannot bypass product checks',async()=>{
      const p=await product('Access zero'); const round=await create({scope_type:'products',scope:{product_ids:[p]}}); const [check]=await checks(round);
      await assert.rejects(save(check,0,[],outsider),/CI_ACCESS_DENIED/); assert.equal((await actor(outsider,c=>c.query('select * from ci_stock_count_product_checks'))).rowCount,0);
      await assert.rejects(actor(staff,c=>c.query('update ci_stock_count_product_checks set physical_quantity=0 where id=$1',[check.id])),/permission denied/);
      await save(check,0); await assert.rejects(finish(round,staff),/CI_ACCESS_DENIED/);
      await assert.rejects(rpc(admin,'ci_approve_stock_count',[check.count_id,'bypass'],['uuid','text']),/CI_COUNT_USE_ROUND/);
      await assert.rejects(rpc(admin,'ci_approve_unified_stock_count',[round,'bypass'],['uuid','text']),/CI_COUNT_USE_ROUND/);
      assert.equal((await finish(round)).status,'approved');
    });
    await t.test('legacy approval cannot approve a positive-only sibling of a product-check count',async()=>{
      const round=await create({scope_type:'products',scope:{product_ids:[positive,imm]}});
      const member=await owner(async c=>(await c.query('select che_count_id id from ci_unified_stock_counts where id=$1',[round])).rows[0].id);
      await owner(c=>c.query('update ci_stock_count_lines set physical_quantity=snapshot_quantity,counted_at=now(),counted_by=$2 where count_id=$1',[member,admin]));
      await assert.rejects(rpc(admin,'ci_approve_stock_count',[member,'must not split round'],['uuid','text']),/CI_COUNT_USE_ROUND/);
      assert.equal((await owner(c=>c.query('select status from ci_stock_counts where id=$1',[member]))).rows[0].status,'draft');
    });
    await t.test('equal totals after receipt still report LOT allocation adjustments in saved progress',async()=>{
      const p=await product('Allocation zero'); const round=await create({scope_type:'products',scope:{product_ids:[p]}}); const [check]=await checks(round);
      await save(check,5,[found('FOUND',5)]); await seed(p,'RECEIVED',5); assert.equal((await finish(round)).status,'recount');
      await save(check,5,[found('FOUND',5)]);
      assert.equal(await owner(async c=>(await c.query('select variance_lines from ci_stock_count_progress where count_id=$1',[check.count_id])).rows[0].variance_lines),1);
      const before=await ledger(); assert.equal((await finish(round)).adjusted_lines,2); assert.equal(Number((await ledger()).s),Number(before.s));
    });
    await t.test('failed finalization rolls back ordinary adjustments and newly found LOTs together',async()=>{
      const p=await product('Rollback zero'); const unused=await rpc<string>(admin,'ci_create_location_v2',[{warehouse_id:1,code:'ROLLBACK-LOC',name:'Rollback',location_type:'cabinet'}],['jsonb']);
      const round=await create({scope_type:'products',scope:{product_ids:[positive,p]}}); const [check]=await checks(round);
      await save(check,2,[found('ROLLBACK-NEW',2,unused)]);
      const regular=(await owner(c=>c.query('select l.* from ci_stock_count_lines l join ci_unified_stock_counts b on l.count_id in(b.che_count_id,b.imm_count_id) where b.id=$1',[round]))).rows[0];
      await rpc(staff,'ci_set_stock_count_line_state',[regular.count_id,regular.id,true,9],['uuid','uuid','boolean','numeric']);
      await owner(c=>c.query('update ci_locations set active=false where id=$1',[unused])); const before=await ledger();
      await assert.rejects(finish(round),/CI_COUNT_FOUND_LOTS_INVALID/); assert.deepEqual(await ledger(),before);
      assert.equal((await owner(c=>c.query('select * from ci_stock_lots where product_id=$1',[p]))).rowCount,0);
      assert.equal((await owner(c=>c.query('select status from ci_stock_counts where id=$1',[regular.count_id]))).rows[0].status,'draft');
    });
    await t.test('eligible locations respect warehouse links without granting junction table access',async()=>{
      const loc=await rpc<string>(admin,'ci_create_location_v2',[{warehouse_id:1,code:'CHE-ONLY-CHOICE',name:'CHE only',location_type:'cabinet'}],['jsonb']);
      await owner(c=>c.query('delete from ci_location_warehouses where location_id=$1 and warehouse_id=2',[loc]));
      const rows=(await actor(admin,c=>c.query<{location_id:string;warehouse_id:number}>('select * from ci_stock_count_locations()'))).rows;
      assert.deepEqual(rows.filter(r=>r.location_id===loc).map(r=>r.warehouse_id),[1]);
      assert.equal((await actor(outsider,c=>c.query('select * from ci_stock_count_locations()'))).rowCount,0);
      await assert.rejects(actor(staff,c=>c.query('select * from ci_location_warehouses')),/permission denied/);
    });
    await t.test('concurrent unique creation keys cannot silently open overlapping rounds',async()=>{
      const drafts=await owner(async c=>(await c.query('select b.id from ci_unified_stock_counts b where not exists(select 1 from ci_stock_counts c where c.id in(b.che_count_id,b.imm_count_id) and c.status<>\'draft\')')).rows.map(r=>r.id));
      if(drafts.length) await rpc(admin,'ci_delete_stock_count_rounds',[drafts],['uuid[]']);
      const results=await Promise.allSettled([create({scope_type:'group',scope:{warehouse_id:1},allow_parallel:false}),create({scope_type:'group',scope:{warehouse_id:1},allow_parallel:false})]);
      assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
      const rejected=results.find(r=>r.status==='rejected'); assert.match(String(rejected?.status==='rejected'?rejected.reason:''),/CI_COUNT_OPEN_ROUND_EXISTS/);
    });
  } finally { await owner(c=>c.query(`drop database ${db} with (force)`),root); }
});
