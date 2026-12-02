import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Client } from 'pg';

const root = process.env.CI_TEST_DATABASE_URL;
if (!root) throw new Error('Set CI_TEST_DATABASE_URL to disposable loopback PostgreSQL');
const rootUrl = new URL(root);
if (!['localhost','127.0.0.1','::1'].includes(rootUrl.hostname) || rootUrl.pathname !== '/postgres') throw new Error('Only loopback /postgres is allowed');
const dbName = `ci_po_seller_${process.pid}_${Math.floor(Math.random()*100000)}`;
const dbUrl = new URL(rootUrl); dbUrl.pathname = '/' + dbName;
const admin = randomUUID(), seller = randomUUID(), seller2 = randomUUID(), cheOnly = randomUUID(), denied = randomUUID(), outsider = randomUUID();
const signatureA = 'data:image/png;base64,iVBORw0KGgo=';
const signatureB = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
const snapshotMigration = '20261201110000_ci_po_signature_snapshot.sql';
const reviseMigration = '20261202103200_ci_po_revision_before_seller.sql';
const supervisorMigration = '20261202104500_ci_po_supervisor_revision.sql';
const admin2 = randomUUID(), supervisor = randomUUID(), limitedSupervisor = randomUUID(), limitedAdmin = randomUUID(), otherStaff = randomUUID();
async function connect(url = dbUrl.toString()) {
  const c = new Client({ connectionString: url }); await c.connect(); return c;
}
async function actor<T>(user: string, fn: (c: Client) => Promise<T>) {
  const c = await connect();
  try {
    await c.query('begin'); await c.query('set local role authenticated');
    await c.query("select set_config('request.jwt.claim.sub',$1,true)",[user]);
    const result = await fn(c); await c.query('commit'); return result;
  } catch (e) { await c.query('rollback'); throw e; } finally { await c.end(); }
}
async function rpc<T>(user: string, sql: string, params: unknown[]) {
  return actor(user, async c => (await c.query<{result:T}>(sql,params)).rows[0].result);
}
type Ack = { acknowledged_at: string; acknowledged_by: string; acknowledged_by_name: string; acknowledged_signature_png_snapshot: string | null };

test('seller confirmation: authorization, first writer, revocation, history and no stock changes', { timeout: 180000 }, async () => {
  const rootClient = await connect(rootUrl.toString());
  try { await rootClient.query(`create database ${dbName}`); } finally { await rootClient.end(); }
  try {
    const c = await connect();
    try {
      await c.query(await readFile('tests/db/bootstrap.sql','utf8'));
      // Exercise the exact storage RLS policies in disposable SQL, not the remote Storage API.
      await c.query("create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]); create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text,owner_id text default auth.uid()::text); alter table storage.objects enable row level security; grant usage on schema storage to authenticated; grant select,insert,update,delete on storage.objects to authenticated;");
      // Disposable stand-in exercises the exact private-channel RLS predicate and
      // recorded wake events; production transport is verified separately.
      await c.query("create schema realtime; create table realtime.messages(topic text not null,extension text not null,payload jsonb,event text,private boolean); alter table realtime.messages enable row level security; grant usage on schema realtime to anon,authenticated; grant select,insert on realtime.messages to anon,authenticated; create function realtime.topic() returns text language sql stable as $$select nullif(current_setting('realtime.topic',true),'')$$; create function realtime.send(payload jsonb,event text,topic text,private boolean) returns void language sql as $$insert into realtime.messages(topic,extension,payload,event,private) values($3,'broadcast',$1,$2,$4)$$;");
      for (const name of (await readdir('supabase/migrations')).filter(n=>n.endsWith('.sql') && n !== snapshotMigration && n !== reviseMigration && n !== supervisorMigration).sort())
        await c.query(await readFile(path.join('supabase/migrations',name),'utf8'));
      for (const [id,ephis,display,role,warehouses] of [
        [admin,'admin','Admin','admin',[1,2]],
        [admin2,'admin2','Admin Two','admin',[1,2]],
        [supervisor,'supervisor','Supervisor','supervisor',[1,2]],
        [limitedSupervisor,'limitedsup','CHE Supervisor','supervisor',[1]],
        [limitedAdmin,'limitedadmin','CHE Admin','admin',[1]],
        [otherStaff,'otherstaff','Other Staff','staff',[1,2]],
        [seller,'seller','Seller One','viewer',[1,2]],
        [seller2,'seller2','Seller Two','viewer',[1,2]],
        [cheOnly,'cheonly','CHE Viewer','viewer',[1]],
        [denied,'denied','Denied','viewer',[1,2]],
        [outsider,'outsider','Outsider','viewer',[2]],
      ] as const) {
        await c.query('insert into auth.users(id) values($1)',[id]);
        await c.query('insert into ci_user_profiles(user_id,ephis_id,display_name,active) values($1,$2,$3,true)',[id,ephis,display]);
        for (const wh of warehouses) await c.query('insert into ci_user_access(user_id,warehouse_id,role,active) values($1,$2,$3,true)',[id,wh,role]);
      }
    } finally { await c.end(); }
    const grant = (u:string,ephis:string,enabled:boolean) => rpc(u,'select ci_set_po_confirmation_permission($1,$2) result',[ephis,enabled]);
    const eligible = (u:string,id:string) => rpc<boolean>(u,'select ci_can_seller_confirm_purchase_order($1) result',[id]);
    const confirm = (u:string,id:string) => rpc<Ack>(u,'select ci_confirm_purchase_order_as_seller($1) result',[id]);
    const confirmSigned = (u:string,id:string) => rpc<Ack>(u,'select ci_confirm_purchase_order_as_seller_signed($1) result',[id]);
    const sellerSnapshot = (u:string,id:string) => actor(u,c=>c.query('select acknowledged_signature_png_snapshot from ci_purchase_orders where id=$1',[id]));
    const createProduct = (wh:number,name:string) => rpc<string>(admin,'select ci_create_product($1::jsonb) result',[JSON.stringify({warehouse_id:wh,product_type:'reagent',source_name:name,current_ref:'REF-'+name,manufacturer_barcode:'BC-'+name})]);
    const che = await createProduct(1,'CHE'), imm = await createProduct(2,'IMM');
    const createOrder = (done:boolean,ids:string[]) => rpc<{id:string}>(admin,'select ci_save_purchase_order($1::jsonb) result',[JSON.stringify({client_key:randomUUID(),confirm:done,lines:ids.map(id=>({product_id:id,order_quantity:1}))})]);
    const legacy = await createOrder(true,[che]);
    const preUpgradeDraft = await createOrder(false,[che]);
    const migration = await connect();
    try { await migration.query(await readFile(path.join('supabase/migrations', snapshotMigration), 'utf8')); await migration.query(await readFile(path.join('supabase/migrations', reviseMigration), 'utf8')); await migration.query(await readFile(path.join('supabase/migrations', supervisorMigration), 'utf8')); } finally { await migration.end(); }
    const snapshot = (user:string,id:string) => actor(user,c=>c.query(
      'select signer_name_snapshot, signature_png_snapshot, confirmed_by, confirmed_at from ci_purchase_orders where id=$1',[id]));
    assert.equal((await snapshot(admin,legacy.id)).rows[0].signature_png_snapshot,null);
    assert.equal((await snapshot(admin,legacy.id)).rows[0].signer_name_snapshot,null);
    assert.equal((await snapshot(outsider,legacy.id)).rowCount,0);
    const saveSignature = (user:string,png:string) => rpc(user,'select ci_save_my_signature($1) result',[png]);
    await saveSignature(admin,signatureA);
    await saveSignature(seller,signatureB);
    const oldAppPayload = {client_key:randomUUID(),confirm:true,lines:[{product_id:che,order_quantity:1}]};
    const oldApp = await actor(admin,async c => {
      await c.query("select set_config('ci.po_use_saved_signature','on',true)");
      return (await c.query<{result:{id:string}}>('select ci_save_purchase_order($1::jsonb) result',[JSON.stringify(oldAppPayload)])).rows[0].result;
    });
    assert.equal((await snapshot(admin,oldApp.id)).rows[0].signature_png_snapshot,null);
    // Hosted PostgreSQL can reject custom GUCs. Consent must be a JSON boolean,
    // not client-supplied signer data, a string, or a session parameter.
    for (const consent of [false, 'true', null]) {
      const unsignedOrder = await rpc<{id:string}>(admin,'select ci_save_purchase_order($1::jsonb) result',
        [JSON.stringify({...oldAppPayload,client_key:randomUUID(),use_saved_signature:consent,signature_png_snapshot:signatureB,confirmed_by:seller})]);
      const stored = (await snapshot(admin,unsignedOrder.id)).rows[0];
      assert.equal(stored.signature_png_snapshot,null);
      assert.equal(stored.confirmed_by,admin);
    }
    const oldAppRetry = await rpc<{id:string;already:boolean}>(admin,'select ci_save_purchase_order($1::jsonb) result',
      [JSON.stringify({...oldAppPayload,use_saved_signature:true})]);
    assert.equal(oldAppRetry.id,oldApp.id);
    assert.equal(oldAppRetry.already,true);
    assert.equal((await snapshot(admin,oldApp.id)).rows[0].signature_png_snapshot,null);
    await assert.rejects(actor(admin,c=>c.query("select ci_private.save_purchase_order_impl('{}'::jsonb)")),/permission denied/);
    const updateName = async (name:string) => {
      const connection = await connect();
      try { await connection.query('update ci_user_profiles set display_name=$1 where user_id=$2',[name,admin]); }
      finally { await connection.end(); }
    };
    await updateName('Current signer');
    const finalizeDraft = (user:string) => rpc<{id:string;already:boolean}>(user,'select ci_save_purchase_order($1::jsonb) result',
      [JSON.stringify({id:preUpgradeDraft.id,confirm:true,use_saved_signature:true,lines:[{product_id:che,order_quantity:1}],confirmed_by:seller,signature_png_snapshot:signatureB})]);
    await assert.rejects(finalizeDraft(seller),/CI_ACCESS_DENIED/);
    const [first,retry] = await Promise.all([finalizeDraft(admin),finalizeDraft(admin)]);
    assert.equal(first.id,retry.id);
    assert.notEqual(first.already,retry.already);
    const frozen = (await snapshot(admin,first.id)).rows[0];
    assert.equal(frozen.signature_png_snapshot,signatureA);
    assert.equal(frozen.signer_name_snapshot,'Current signer');
    assert.equal(frozen.confirmed_by,admin);
    assert.ok(frozen.confirmed_at);
    assert.deepEqual((await snapshot(seller,first.id)).rows[0],frozen);
    assert.equal((await snapshot(outsider,first.id)).rowCount,0);
    assert.equal((await actor(seller,c=>c.query('select signature_png from ci_user_signatures where user_id=$1',[admin]))).rowCount,0);
    await assert.rejects(actor(admin,c=>c.query('update ci_purchase_orders set signature_png_snapshot=$1 where id=$2',[signatureB,first.id])),/permission denied/);
    await saveSignature(admin,signatureB);
    assert.deepEqual((await snapshot(admin,first.id)).rows[0],frozen);
    assert.equal((await snapshot(admin,legacy.id)).rows[0].signature_png_snapshot,null);
    const immutable = await connect();
    try {
      await assert.rejects(immutable.query('update ci_purchase_orders set confirmed_at=confirmed_at + interval \'1 day\' where id=$1',[first.id]),/CI_PO_SNAPSHOT_IMMUTABLE/);
    } finally { await immutable.end(); }
    await rpc(admin,'select ci_clear_my_signature() result',[]);
    await updateName('Admin');
    assert.deepEqual((await snapshot(admin,first.id)).rows[0],frozen);
    const order = await createOrder(true,[che,imm]), draft = await createOrder(false,[che]), other = await createOrder(true,[che]);
    const unsigned = (await snapshot(admin,order.id)).rows[0];
    assert.equal(unsigned.signature_png_snapshot,null);
    assert.equal(unsigned.signer_name_snapshot,'Admin');
    const editable = await createOrder(true,[che]);
    const readEditable = () => actor(admin,c=>c.query('select po_number,confirmed_at,order_revision,signature_png_snapshot from ci_purchase_orders where id=$1',[editable.id]));
    const oldEditable = (await readEditable()).rows[0];
    const revise = (u:string,revision:number,products:string[],qty:number) => rpc(u,'select ci_revise_purchase_order($1::jsonb) result',[JSON.stringify({id:editable.id,expected_revision:revision,use_saved_signature:true,lines:products.map(product_id=>({product_id,order_quantity:qty}))})]);
    await assert.rejects(revise(seller,0,[imm],2),/CI_ACCESS_DENIED/);
    await assert.rejects(revise(admin,0,[imm],0),/CI_PO_EMPTY/);
    await revise(admin,0,[imm],2);
    const revised = (await readEditable()).rows[0];
    assert.equal(revised.po_number,oldEditable.po_number);
    assert.deepEqual(revised.confirmed_at,oldEditable.confirmed_at);
    assert.equal(revised.order_revision,1);
    const revisedLines = await actor(admin,c=>c.query('select product_id,order_quantity from ci_purchase_order_lines where purchase_order_id=$1',[editable.id]));
    assert.equal(revisedLines.rows.length,1);
    assert.equal(revisedLines.rows[0].product_id,imm);
    assert.equal(Number(revisedLines.rows[0].order_quantity),2);
    await assert.rejects(revise(admin,0,[che],3),/CI_PO_REVISION_CHANGED/);
    const managed = await createOrder(true,[che,imm]);
    const managedChe = await createOrder(true,[che]);
    const managedBefore = (await actor(admin,c=>c.query('select po_number,created_by,confirmed_at from ci_purchase_orders where id=$1',[managed.id]))).rows[0];
    const manage = (u:string,id:string,revision:number,products:string[]) => rpc(u,'select ci_revise_purchase_order($1::jsonb) result',[JSON.stringify({id,expected_revision:revision,use_saved_signature:true,lines:products.map(product_id=>({product_id,order_quantity:2}))})]);
    await assert.rejects(manage(otherStaff,managed.id,0,[che]),/CI_ACCESS_DENIED/);
    await assert.rejects(manage(limitedSupervisor,managed.id,0,[che]),/CI_ACCESS_DENIED/);
    await assert.rejects(manage(limitedSupervisor,managedChe.id,0,[che,imm]),/CI_ACCESS_DENIED/);
    await saveSignature(admin2,signatureA);
    await manage(admin2,managed.id,0,[che,imm]);
    const managedSnapshot = (await snapshot(admin,managed.id)).rows[0];
    assert.equal(managedSnapshot.confirmed_by,admin2);
    assert.equal(managedSnapshot.signer_name_snapshot,'Admin Two');
    assert.equal(managedSnapshot.signature_png_snapshot,signatureA);
    assert.deepEqual((await actor(admin,c=>c.query('select po_number,created_by,confirmed_at from ci_purchase_orders where id=$1',[managed.id]))).rows[0],managedBefore);
    await manage(supervisor,managed.id,1,[imm]);
    assert.equal((await snapshot(admin,managed.id)).rows[0].signer_name_snapshot,'Supervisor');
    assert.equal((await snapshot(admin,managed.id)).rows[0].signature_png_snapshot,null);
    await manage(limitedSupervisor,managedChe.id,0,[che]);
    const original = await actor(admin,c=>c.query('select * from ci_purchase_order_lines where purchase_order_id=$1 order by id',[order.id]));
    const ledgerBefore = await actor(admin,c=>c.query('select count(*) n from ci_stock_movement_lines'));
    await assert.rejects(grant(seller,'seller',true),/CI_ACCESS_DENIED/);
    await assert.rejects(confirm(seller,order.id),/CI_ACCESS_DENIED/);
    assert.equal(await eligible(seller,order.id),false);
    await grant(admin,'seller',true); await grant(admin,'seller2',true); await grant(admin,'cheonly',true);
    assert.equal(await eligible(seller,order.id),true);
    const deliveryAccess=(u:string,id:string,upload:boolean)=>rpc<boolean>(u,'select ci_po_delivery_access($1,$2) result',[id,upload]);
    const objectName=order.id+'/'+randomUUID()+'_ZGVsaXZlcnkueGxzeA';
    const attach=(u:string)=>actor(u,c=>c.query("insert into storage.objects(bucket_id,name) values('ci-po-delivery-excel',$1)",[objectName]));
    const readAttachments=(u:string)=>actor(u,c=>c.query("select name from storage.objects where bucket_id='ci-po-delivery-excel' and name=$1",[objectName]));
    assert.equal(await deliveryAccess(seller,order.id,true),false);
    assert.equal(await deliveryAccess(admin,order.id,true),false);
    await assert.rejects(attach(seller),/row-level security/);
    await assert.rejects(attach(admin),/row-level security/);

    await assert.rejects(confirmSigned(seller,editable.id),/CI_PO_REVISION_CHANGED/);
    await assert.rejects(rpc(seller,'select ci_confirm_purchase_order_as_seller_revision($1,$2) result',[editable.id,0]),/CI_PO_REVISION_CHANGED/);
    await rpc(seller,'select ci_confirm_purchase_order_as_seller_revision($1,$2) result',[editable.id,1]);
    await assert.rejects(revise(admin,1,[che],3),/CI_PO_NOT_EDITABLE/);
    await rpc(seller,'select ci_confirm_purchase_order_as_seller_revision($1,$2) result',[managed.id,2]);
    await assert.rejects(manage(admin2,managed.id,2,[che]),/CI_PO_NOT_EDITABLE/);
    assert.equal(await eligible(cheOnly,order.id),false);
    assert.equal(await eligible(cheOnly,other.id),true);
    assert.equal(await eligible(seller,draft.id),false);
    await assert.rejects(confirm(cheOnly,order.id),/CI_ACCESS_DENIED/);
    await assert.rejects(confirm(seller,draft.id),/CI_ACCESS_DENIED/);
    await assert.rejects(confirm(denied,order.id),/CI_ACCESS_DENIED/);
    await assert.rejects(actor(seller,c=>c.query('update ci_purchase_orders set acknowledged_at=now() where id=$1',[order.id])),/permission denied/);
    await assert.rejects(actor(seller,c=>c.query('update ci_user_profiles set can_confirm_purchase_orders=true where user_id=$1',[seller])),/permission denied/);
    await assert.rejects(rpc(seller,'select ci_cancel_purchase_order($1) result',[order.id]),/CI_ACCESS_DENIED/);
    await saveSignature(seller2,signatureA);
    await assert.rejects(confirmSigned(cheOnly,order.id),/CI_ACCESS_DENIED/);
    await assert.rejects(confirmSigned(denied,order.id),/CI_ACCESS_DENIED/);
    const [a,b] = await Promise.all([confirmSigned(seller,order.id),confirmSigned(seller2,order.id)]);
    assert.deepEqual(a,b); assert.ok((a.acknowledged_by === seller || a.acknowledged_by === seller2));
    const otherSeller=a.acknowledged_by===seller?seller2:seller;
    assert.equal(await deliveryAccess(a.acknowledged_by,order.id,true),true);
    assert.equal(await deliveryAccess(otherSeller,order.id,true),false);
    assert.equal(await deliveryAccess(admin,order.id,true),true);
    assert.equal(await deliveryAccess(admin2,order.id,true),true);
    assert.equal(await deliveryAccess(limitedAdmin,order.id,true),false);
    assert.equal(await deliveryAccess(supervisor,order.id,true),false);
    assert.equal(await deliveryAccess(otherStaff,order.id,true),false);
    assert.equal(await deliveryAccess(cheOnly,order.id,false),false);
    await assert.rejects(attach(otherSeller),/row-level security/);
    await assert.rejects(attach(limitedAdmin),/row-level security/);
    await assert.rejects(attach(supervisor),/row-level security/);
    await assert.rejects(attach(otherStaff),/row-level security/);
    await assert.rejects(actor(admin,c=>c.query("insert into storage.objects(bucket_id,name,owner_id) values('ci-po-delivery-excel',$1,$2)",[objectName,seller])),/row-level security/);
    const preInbox=await rpc<{topic:string;unread:number}>(admin,'select ci_notification_inbox(0) result',[]);
    assert.equal(preInbox.unread,0);
    await attach(a.acknowledged_by);
    type Notice={id:string;fileKey:string;poId:string;actorName:string;readAt:string|null;status:string};
    type Inbox={topic:string|null;total:number;unread:number;items:Notice[]};
    const inbox=(u:string)=>rpc<Inbox>(u,'select ci_notification_inbox(0) result',[]);
    const mark=(u:string,id:string|null)=>rpc<number>(u,'select ci_notification_mark_read($1) result',[id]);
    const adminInbox=await inbox(admin);
    assert.equal(adminInbox.unread,1);
    assert.equal(adminInbox.items[0].fileKey,objectName.split('/')[1]);
    assert.equal(adminInbox.items[0].actorName,a.acknowledged_by_name);
    assert.equal(adminInbox.items[0].status,'pending');
    assert.match(adminInbox.topic??'',/^ci-notify:/);
    assert.equal(adminInbox.topic,preInbox.topic);
    const wakeQA=await connect();
    try {
      await wakeQA.query('begin');
      await wakeQA.query('set local role anon');
      await wakeQA.query("select set_config('realtime.topic',$1,true)",[adminInbox.topic]);
      const wake=await wakeQA.query('select event,payload,private from realtime.messages');
      assert.deepEqual(wake.rows,[{event:'changed',payload:{},private:true}]);
      await wakeQA.query("select set_config('realtime.topic','ci-notify:unknown',true)");
      assert.equal((await wakeQA.query('select * from realtime.messages')).rowCount,0);
      await wakeQA.query('rollback');
    } finally {await wakeQA.end();}
    const noAnonymous=await connect();
    try {
      await noAnonymous.query('begin');
      await noAnonymous.query('set local role anon');
      await assert.rejects(noAnonymous.query('select public.ci_notification_inbox(0)'),/permission denied/);
      await noAnonymous.query('rollback');
    } finally {await noAnonymous.end();}
    assert.equal((await inbox(supervisor)).unread,1);
    assert.equal((await inbox(otherStaff)).unread,1);
    assert.equal((await inbox(limitedAdmin)).unread,0);
    assert.equal((await inbox(cheOnly)).unread,0);
    assert.equal((await inbox(a.acknowledged_by)).topic,null);
    assert.notEqual((await inbox(supervisor)).topic,adminInbox.topic);
    assert.equal(await mark(supervisor,adminInbox.items[0].id),0);
    assert.equal(await mark(admin,adminInbox.items[0].id),1);
    assert.equal((await inbox(admin)).unread,0);
    assert.equal((await inbox(supervisor)).unread,1);
    assert.equal(await mark(admin,adminInbox.items[0].id),0);
    await assert.rejects(actor(admin,c=>c.query('select * from ci_private.notifications')),/permission denied/);
    const adminObject=order.id+'/'+randomUUID()+'_YWRtaW4ueGxzeA';
    await actor(admin,c=>c.query("insert into storage.objects(bucket_id,name) values('ci-po-delivery-excel',$1)",[adminObject]));
    assert.equal((await inbox(admin)).unread,0); // no self-notification
    assert.equal((await inbox(admin2)).unread,2);
    assert.equal((await inbox(supervisor)).unread,2);
    assert.equal(await mark(supervisor,null),2);
    assert.equal((await inbox(supervisor)).unread,0);
    assert.equal((await inbox(admin2)).unread,2);
    const uploaded=await rpc<{key:string;uploaderName:string}[]>(admin,'select ci_po_delivery_queue($1,null) result',[order.id]);
    assert.equal(uploaded.find(x=>x.key===adminObject.split('/')[1])?.uploaderName,'Admin');
    assert.equal(uploaded.find(x=>x.key===objectName.split('/')[1])?.uploaderName,a.acknowledged_by_name);
    assert.equal((await readAttachments(admin)).rowCount,1);
    assert.equal((await readAttachments(a.acknowledged_by)).rowCount,1);
    assert.equal((await readAttachments(cheOnly)).rowCount,0);
    assert.equal((await actor(a.acknowledged_by,c=>c.query("delete from storage.objects where name=$1",[objectName]))).rowCount,0);

    assert.ok(a.acknowledged_at); assert.ok(['Seller One','Seller Two'].includes(a.acknowledged_by_name));
    assert.equal(a.acknowledged_signature_png_snapshot,a.acknowledged_by === seller ? signatureB : signatureA);
    assert.deepEqual(await confirm(seller,order.id),a);
    assert.equal((await sellerSnapshot(admin,order.id)).rows[0].acknowledged_signature_png_snapshot,a.acknowledged_signature_png_snapshot);
    await rpc(a.acknowledged_by,'select ci_clear_my_signature() result',[]);
    assert.deepEqual(await confirmSigned(seller,order.id),a);
    const oldSellerOrder = await createOrder(true,[che]);
    await saveSignature(seller,signatureB);
    const oldSellerAck = await confirm(seller,oldSellerOrder.id);
    assert.equal(oldSellerAck.acknowledged_signature_png_snapshot,null);
    assert.deepEqual(await confirmSigned(seller,oldSellerOrder.id),oldSellerAck);
    const unsignedSellerOrder = await createOrder(true,[che]);
    await rpc(seller,'select ci_clear_my_signature() result',[]);
    assert.equal((await confirmSigned(seller,unsignedSellerOrder.id)).acknowledged_signature_png_snapshot,null);
    await assert.rejects(actor(seller,c=>c.query('update ci_purchase_orders set acknowledged_signature_png_snapshot=$1 where id=$2',[signatureA,order.id])),/permission denied/);
    assert.deepEqual((await snapshot(seller,order.id)).rows[0],unsigned);
    assert.equal(await eligible(seller,order.id),false);
    const after = await actor(admin,c=>c.query('select * from ci_purchase_order_lines where purchase_order_id=$1 order by id',[order.id]));
    assert.deepEqual(after.rows,original.rows);
    await grant(admin,'seller',false);
    assert.equal(await eligible(seller,other.id),false);
    await assert.rejects(confirm(seller,other.id),/CI_ACCESS_DENIED/);
    await rpc(admin,'select ci_cancel_purchase_order($1) result',[order.id]);
    assert.equal(await deliveryAccess(a.acknowledged_by,order.id,true),false);
    assert.equal(await deliveryAccess(admin,order.id,true),false);
    assert.equal((await readAttachments(admin)).rowCount,1);
    await assert.rejects(confirm(seller2,order.id),/CI_PO_SELLER_NOT_ORDERED/);
    const history = await actor(admin,c=>c.query('select status,acknowledged_by,acknowledged_by_name,acknowledged_at from ci_purchase_orders where id=$1',[order.id]));
    assert.equal(history.rows[0].status,'cancelled');
    assert.equal(history.rows[0].acknowledged_by,a.acknowledged_by);
    assert.equal(new Date(history.rows[0].acknowledged_at).toISOString(),new Date(a.acknowledged_at).toISOString());
    assert.equal(history.rows[0].acknowledged_by_name,a.acknowledged_by_name);
    assert.deepEqual((await actor(admin,c=>c.query('select count(*) n from ci_stock_movement_lines'))).rows,ledgerBefore.rows);
    // Linked delivery receiving: one draft per Bill, immutable source identity,
    // existing finalization path, and net PO progress after reversal.
    const receivingOrder=await createOrder(true,[che]);
    await confirmSigned(seller2,receivingOrder.id);
    const receivingPo=(await actor(admin,c=>c.query('select po_number from ci_purchase_orders where id=$1',[receivingOrder.id]))).rows[0].po_number;
    const receivingVendor=await rpc<string>(admin,'select ci_create_vendor($1::jsonb) result',[JSON.stringify({vendorCode:'V-PO-DELIVERY',name:'Delivery QA'})]);
    const receivingLoc=await rpc<string>(admin,'select ci_create_location_v2($1::jsonb) result',[JSON.stringify({warehouse_id:1,code:'PO-DELIVERY-QA',name:'Delivery QA shelf',location_type:'refrigerator'})]);
    const fileKey=randomUUID()+'_ZGVsaXZlcnkueGxzeA',secondKey=randomUUID()+'_ZGVsaXZlcnkueGxzeA';
    const putFile=(key:string)=>actor(seller2,c=>c.query("insert into storage.objects(bucket_id,name) values('ci-po-delivery-excel',$1)",[receivingOrder.id+'/'+key]));
    await putFile(fileKey);
    await actor(admin,c=>c.query("insert into storage.objects(bucket_id,name) values('ci-po-delivery-excel',$1)",[receivingOrder.id+'/'+secondKey]));
    const receiptLines=[{id:randomUUID(),productId:che,orderedQuantity:'1',packages:[{id:randomUUID(),quantity:'1',lot:'PO-DELIVERY-LOT',expiry:'2028-12-31',locationId:receivingLoc}]}];
    const assessment={correct_product:true,correct_quantity:true,packaging_ok:true,temperature_required:false,temperature_ok:null,shelf_life_ok:null,documentation_complete:true,delivery_discrepancy:false,has_complaint:false,reason_codes:[],other_reason_detail:null,notes:null};
    const claim=(u:string,key:string)=>rpc<{id:string;existingInvoice:boolean;existingDraft:boolean}>(u,'select ci_po_claim_delivery($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) result',[receivingOrder.id,key,receivingVendor,'PO-DELIVERY-BILL','2026-12-02',JSON.stringify(receiptLines),JSON.stringify(assessment)]);
    const queue=(u:string)=>rpc<{key:string;status:string;draftId:string|null;invoiceId:string|null;canReceive:boolean}[]>(u,'select ci_po_delivery_queue($1,null) result',[receivingOrder.id]);
    assert.equal((await queue(seller2)).find(x=>x.key===fileKey)?.canReceive,false);
    await assert.rejects(claim(seller2,fileKey),/CI_ACCESS_DENIED/);
    await assert.rejects(claim(admin,randomUUID()+'_ZGVsaXZlcnkueGxzeA'),/CI_PO_DELIVERY_FILE_NOT_FOUND/);
    const claims=await Promise.allSettled([claim(admin,fileKey),claim(otherStaff,fileKey)]);
    assert.equal(claims.filter(x=>x.status==='fulfilled').length,1);
    const winner=claims[0].status==='fulfilled'?admin:otherStaff;
    const loser=winner===admin?otherStaff:admin;
    const linked=(claims.find(x=>x.status==='fulfilled') as PromiseFulfilledResult<{id:string}>).value.id;
    await assert.rejects(claim(loser,fileKey),/CI_PO_DELIVERY_DRAFT_BUSY/);
    assert.equal((await claim(winner,secondKey)).id,linked);
    assert.equal((await queue(winner)).filter(x=>x.status==='draft'&&x.draftId===linked).length,2);
    assert.equal((await queue(loser)).filter(x=>x.draftId!==null).length,0);
    assert.equal(await rpc<boolean>(winner,'select ci_po_delivery_draft_locked($1) result',[linked]),true);
    assert.equal(await rpc<boolean>(loser,'select ci_po_delivery_draft_locked($1) result',[linked]),false);
    await assert.rejects(rpc(winner,'select ci_save_receive_draft($1,$2::jsonb,$3::jsonb,$4::jsonb,4::smallint) result',[linked,JSON.stringify({vendorId:receivingVendor,invoiceNumber:'CHANGED',invoiceDate:'2026-12-02',poNumber:receivingPo}),JSON.stringify(receiptLines),JSON.stringify(assessment)]),/CI_PO_DELIVERY_HEADER_LOCKED/);
    assert.deepEqual((await actor(admin,c=>c.query('select count(*) n from ci_stock_movement_lines'))).rows,ledgerBefore.rows);
    const finalized=await rpc<string>(winner,'select ci_finalize_receive_draft($1) result',[linked]);
    assert.equal(await rpc<string>(winner,'select ci_finalize_receive_draft($1) result',[linked]),finalized);
    assert.equal((await claim(loser,secondKey)).id,finalized);
    assert.equal((await queue(winner)).filter(x=>x.status==='received'&&x.invoiceId===finalized).length,2);
    assert.equal((await inbox(admin)).items.find(x=>x.poId===receivingOrder.id)?.status,'received');
    const quantities=()=>rpc<{productId:string;received:number}[]>(admin,'select ci_po_received_quantities($1) result',[receivingOrder.id]);
    assert.equal(Number((await quantities()).find(x=>x.productId===che)?.received),1);
    const receivingTx=(await actor(admin,c=>c.query("select t.id from ci_stock_transactions t join ci_receipts r on r.id=t.receipt_id where r.invoice_id=$1 and t.kind='receive'",[finalized]))).rows[0].id;
    await rpc(admin,'select ci_reverse_transaction($1,$2,$3) result',[receivingTx,'QA reverse delivery',randomUUID()]);
    assert.equal(Number((await quantities()).find(x=>x.productId===che)?.received??0),0);
    const verification = await connect();
    try {
      assert.equal((await verification.query("select has_function_privilege('anon','public.ci_confirm_purchase_order_as_seller(uuid)','EXECUTE') allowed")).rows[0].allowed,false);
      await assert.rejects(verification.query('update ci_purchase_orders set acknowledged_signature_png_snapshot=null where id=$1',[order.id]),/CI_PO_SELLER_SNAPSHOT_IMMUTABLE/);
      assert.equal((await verification.query("select has_function_privilege('anon','public.ci_confirm_purchase_order_as_seller_signed(uuid)','EXECUTE') allowed")).rows[0].allowed,false);
      await verification.query('update ci_user_profiles set active=false where user_id=$1',[seller2]);
    } finally { await verification.end(); }
    assert.equal(await eligible(seller2,other.id),false);
    await assert.rejects(confirm(seller2,other.id),/CI_ACCESS_DENIED/);
  } finally {
    const cleanup=await connect(rootUrl.toString());
    try { await cleanup.query(`drop database if exists ${dbName} with (force)`); } finally { await cleanup.end(); }
  }
});
