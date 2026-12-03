import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { requireAccess, canMutate } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { readAll } from '@/lib/stock-count-data';
import { IssueForm } from '@/components/issue-form';
import { IssueScan } from '@/components/issue-scan';
import { IssueGroupWorkbench, type IssueCandidate, type IssueProduct, type OpenGroup } from '@/components/issue-group-workbench';
import { ProductPicker } from '@/components/product-picker';
import { userMessage } from '@/lib/messages';
import { loadMovementDetails, type MovementDetail, type MovementDetailLine, type MovementTransaction } from '@/lib/stock-history';
import { unitLabel } from '@/lib/units';
import { formatDateTimeBE } from '@/lib/format';
import { loadIssueResult, type IssueResult } from '@/lib/issue-results';
import { IssueResultPanel } from '@/components/issue-result-panel';
import type { IssueDraft, IssueEdit } from '@/lib/issue-cart';

type Product = { id: string; warehouse_id: number; product_code: string; display_name: string };
type Candidate = { lot_id: string; lot_number: string; expiry_date: string; location_id: string; balance: number };
type Location = { id: string; code: string };

export default async function IssuePage({ searchParams }: { searchParams: Promise<{ warehouse?: string; product?: string; lot?: string; error?: string; saved?: string; tx?: string; mode?: string; page?: string; edit?: string }> }) {
  const params = await searchParams;
  const access = await requireAccess();
  const scopeIds = access.warehouses.map(item => Number(item.id));
  const client = await createClient();
  const [productsResult,locationsResult] = client ? await Promise.all([
    readAll<Product>((from,to) => client.from('ci_products').select('id,warehouse_id,product_code,display_name',{count:'exact'}).in('warehouse_id',scopeIds).eq('active',true).order('product_code').order('id').range(from,to)),
    client.from('ci_locations').select('id,code').order('code'),
  ]) : [{ data: [],error:null },{ data: [],error:null }];
  if (productsResult.error || locationsResult.error) return <main className="grid gap-4"><h1 className="page-title">เบิกใช้น้ำยา</h1><p className="error" role="alert">โหลดทะเบียนน้ำยาหรือตำแหน่งไม่ครบ กรุณาโหลดหน้าใหม่อีกครั้ง</p></main>;
  const products = (productsResult.data ?? []) as Product[];
  const locations = new Map(((locationsResult.data ?? []) as Location[]).map(l => [l.id,l.code]));
  const product = products.find(p => p.id === params.product);
  const warehouse = access.warehouses.find(item => Number(item.id) === product?.warehouse_id) ?? access.warehouses[0];
  const { data: candidateData, error } = product && client ? await client.from('ci_fefo_candidates').select('lot_id,lot_number,expiry_date,location_id,balance').eq('warehouse_id',product.warehouse_id).eq('product_id',product.id).order('expiry_date').order('lot_number') : { data: [], error: null };
  const candidates = ((candidateData ?? []) as Candidate[]).map(c => ({...c,location_code: locations.get(c.location_id) ?? '—'}));
  const scannedLot = (params.lot ?? '').trim().slice(0,80);
  const lotMissing = Boolean(product && scannedLot && candidates.length && !candidates.some(c => c.lot_number.trim().toUpperCase() === scannedLot.toUpperCase()));
  const canIssue = product ? canMutate(warehouse.role) : access.warehouses.some(w => canMutate(w.role));
  if (params.mode === 'batch' || params.mode === 'prepare') {
    const allowed = access.warehouses.filter(w => canMutate(w.role)).map(w => Number(w.id));
    const groupPageSize = 10;
    const requestedPage = Number(params.page);
    const groupPage = Number.isSafeInteger(requestedPage) && requestedPage >= 1 && requestedPage <= 10000 ? requestedPage : 1;
    const [available, groups, balances] = client && allowed.length ? await Promise.all([
      readAll<Omit<IssueCandidate,'location_code'>>((from,to) => client.from('ci_fefo_candidates')
        .select('warehouse_id,product_id,lot_id,lot_number,expiry_date,location_id,balance',{count:'exact'})
        .in('warehouse_id',allowed).order('expiry_date').order('lot_number').order('lot_id').order('location_id').range(from,to)),
      client.from('ci_issue_groups').select('id,status,created_at',{count:'exact'})
        .in('status',['pending','picking']).order('created_at',{ascending:false})
        .range((groupPage-1)*groupPageSize,groupPage*groupPageSize-1),
      params.mode==='prepare'
        ? readAll<Omit<IssueCandidate,'location_code'>>((from,to) => client.from('ci_stock_balances')
            .select('warehouse_id,product_id,lot_id,lot_number,expiry_date,location_id,balance',{count:'exact'})
            .in('warehouse_id',allowed).gt('balance',0).order('expiry_date').order('lot_number').order('lot_id').order('location_id').range(from,to))
        : Promise.resolve({data:[],error:null}),
    ]) : [{data:[],error:null},{data:[],error:null,count:0},{data:[],error:null}];
    const recent = groups.data ?? [];
    const {data:counts,error:countsError}=recent.length && client
      ? await client.from('ci_issue_group_lines').select('group_id,picked').in('group_id',recent.map(g=>g.id)).limit(2000)
      : {data:[],error:null};
    const openGroups:OpenGroup[]=recent.map(g=>{
      const subset=(counts??[]).filter(x=>x.group_id===g.id);
      return {id:g.id,status:g.status,created_at:g.created_at,
        line_count:subset.length,done_count:subset.filter(x=>x.picked).length};
    });
    const availableKeys=new Set((available.data??[]).map(x=>x.lot_id+':'+x.location_id));
    const sourceRows=params.mode==='prepare'?(balances.data??[]):(available.data??[]);
    const allCandidates:IssueCandidate[]=sourceRows.map(x=>({
      ...x,warehouse_id:Number(x.warehouse_id),balance:Number(x.balance),
      location_code:locations.get(x.location_id)??'—',
      selectable:params.mode==='batch'||availableKeys.has(x.lot_id+':'+x.location_id),
    }));
    const scopedProducts:IssueProduct[]=products.filter(p=>allowed.includes(Number(p.warehouse_id)));
    let initialDraft:IssueDraft|null=null;
    let edit:IssueEdit|null=null;
    let draftError=false;
    if(params.mode==='prepare'&&client&&allowed.length){
      if(params.edit){
        if(!/^[0-9a-f-]{36}$/i.test(params.edit))return <main><p className="error">ไม่พบรายการเบิก</p><Link href="/issue?mode=prepare">กลับ</Link></main>;
        const [g,rows]=await Promise.all([
          client.from('ci_issue_groups').select('id,purpose,status,updated_at').eq('id',params.edit).eq('created_by',access.userId).maybeSingle(),
          client.from('ci_issue_group_lines').select('warehouse_id,product_id,lot_id,location_id,quantity,override_reason').eq('group_id',params.edit).limit(101)
        ]);
        if(g.error||rows.error||!g.data||!['pending','picking'].includes(g.data.status)||!rows.data?.length||rows.data.some(x=>!allowed.includes(Number(x.warehouse_id))))
          return <main className="grid gap-3"><p className="error">ไม่สามารถแก้ไขรายการเบิกนี้ได้ · รายการอาจปิดแล้วหรือไม่มีสิทธิ์</p><Link className="button secondary" href="/issue?mode=prepare">กลับ</Link></main>;
        const oldLots=await client.from('ci_stock_lots').select('id,lot_number,expiry_date').in('id',rows.data.map(x=>x.lot_id));
        if(oldLots.error)return <main><p className="error">โหลด LOT เดิมไม่สำเร็จ</p></main>;
        edit={id:g.data.id,updatedAt:g.data.updated_at,purpose:g.data.purpose,lines:rows.data.map(x=>{
          const p=products.find(p=>p.id===x.product_id);
          const c=allCandidates.find(c=>c.lot_id===x.lot_id&&c.location_id===x.location_id);
          const l=oldLots.data?.find(l=>l.id===x.lot_id);
          return {...x,warehouse_id:Number(x.warehouse_id),quantity:Number(x.quantity),override_reason:x.override_reason??'',
            product_code:p?.product_code??'—',product_name:p?.display_name??'น้ำยาไม่พร้อมใช้งาน',lot_number:l?.lot_number??'—',
            expiry_date:l?.expiry_date??'',location_code:locations.get(x.location_id)??'—',balance:c?.balance??0};
        })};
      }else{
        const d=await client.from('ci_issue_drafts').select('payload,client_key,saved_at').eq('user_id',access.userId).maybeSingle();
        draftError=Boolean(d.error);
        if(d.data){
          const used=await client.from('ci_issue_groups').select('id').eq('created_by',access.userId).eq('client_key',d.data.client_key).maybeSingle();
          if(!used.error&&!used.data&&Array.isArray(d.data.payload?.lines)){
            initialDraft={...d.data.payload,clientKey:d.data.client_key,savedAt:d.data.saved_at} as IssueDraft;
          }
          if(used.error)draftError=true;
        }
      }
    }
    return <main className="grid gap-5 max-w-[1050px]">
      <div><p className="eyebrow mb-2">Issue / Consumption</p>
      <h1 className="page-title">เบิกใช้น้ำยา</h1>
      <p className="muted text-sm mt-2">เลือกวิธีเบิกตามงานที่กำลังทำ</p></div>
      <nav aria-label="วิธีเบิกออก" className="grid grid-cols-3 gap-2">
        <Link className="button secondary text-center text-xs sm:text-sm min-h-12 px-2" href="/issue">เบิกปกติ</Link>
        <Link className={'button text-center text-xs sm:text-sm min-h-12 px-2 '+(params.mode==='batch'?'':'secondary')} href="/issue?mode=batch">สแกนแบบชุด</Link>
        <Link className={'button text-center text-xs sm:text-sm min-h-12 px-2 '+(params.mode==='prepare'?'':'secondary')} href="/issue?mode=prepare">สร้างรายการเบิก</Link>
      </nav>
      {(available.error||groups.error||balances.error||countsError)&&<p role="alert" className="error">โหลดข้อมูลรายการเบิกไม่ได้ กรุณาลองใหม่</p>}
      {!allowed.length?<p className="notice">บัญชีนี้ไม่มีสิทธิ์เบิกสินค้า</p>
        :!(available.error||groups.error||balances.error||countsError)&&<IssueGroupWorkbench key={access.userId+':'+params.mode+':'+(edit?.id??'new')} userId={access.userId} initialDraft={initialDraft} draftError={draftError} edit={edit} mode={params.mode} products={scopedProducts}
           warehouses={access.warehouses.filter(w=>allowed.includes(Number(w.id))).map(w=>({id:Number(w.id),code:w.code}))}
           candidates={allCandidates} openGroups={openGroups} groupPage={groupPage} groupPageSize={groupPageSize}
           groupTotal={groups.count??0}/>}
    </main>;
  }
  let successReceipt: { transaction: MovementDetail; line: MovementDetailLine; stockTotal: number } | null = null;
  let receiptProblem = '';
  let issueResult: IssueResult | null = null;
  // Show a persisted success receipt only after re-reading the committed transaction and balances.
  if (params.tx && /^[0-9a-f-]{36}$/i.test(params.tx) && client) {
    const lookup = await client.from('ci_stock_transactions')
      .select('id,warehouse_id,kind,created_at,purpose,reason,actor_id,source_transaction_id')
      .eq('id',params.tx).eq('kind','issue').eq('actor_id',access.userId).maybeSingle();
    if (lookup.error || !lookup.data) receiptProblem = 'ไม่สามารถตรวจสอบหลักฐานการเบิกได้';
    else {
      // Balances recorded inside the issue transaction (newer issues); older ones fall back below.
      const evidence = await loadIssueResult(client,[lookup.data.id as string]);
      if (evidence.data) issueResult = evidence.data;
      else try {
        const transactions = await loadMovementDetails(client,[lookup.data as MovementTransaction],access);
        const transaction = transactions[0];
        const line = transaction?.lines[0];
        if (!line || !line.productId || transaction.lines.length !== 1) {
          receiptProblem = 'รายการเบิกสำเร็จ แต่ไม่พบรายละเอียด LOT ครบถ้วน';
        } else {
          const stockResult = await client.from('ci_stock_balances')
            .select('balance',{count:'exact'}).eq('product_id',line.productId)
            .eq('warehouse_id',transaction.warehouse_id).limit(2000);
          if (stockResult.error || (stockResult.count??0) > (stockResult.data?.length??0)) {
            receiptProblem = 'รายการเบิกสำเร็จ แต่ยังอ่านยอดคงเหลือในคลังได้ไม่ครบ';
          } else {
            const stockTotal = (stockResult.data??[]).reduce((sum,row)=>sum+Number(row.balance),0);
            successReceipt = {transaction,line,stockTotal};
          }
        }
      } catch {
        receiptProblem = 'รายการเบิกสำเร็จ แต่ยังอ่านข้อมูลยืนยันหลังเบิกไม่ครบ';
      }
    }
  } else if (params.tx) receiptProblem = 'รหัสหลักฐานการเบิกไม่ถูกต้อง';

  return <main className="grid gap-6 max-w-[900px]"><div><p className="eyebrow mb-2">Issue / Consumption</p><h1 className="page-title">เบิกใช้น้ำยา</h1><p className="muted mt-2 text-sm">ค้นหาหรือสแกนน้ำยา แล้วเลือก LOT ตาม FEFO และระบุจำนวนที่เบิกได้ทันที</p></div><nav aria-label="วิธีเบิกออก" className="grid grid-cols-3 gap-2">
  <Link className="button text-center text-xs sm:text-sm min-h-12 px-2" href="/issue">เบิกปกติ</Link>
  <Link className="button secondary text-center text-xs sm:text-sm min-h-12 px-2" href="/issue?mode=batch">สแกนแบบชุด</Link>
  <Link className="button secondary text-center text-xs sm:text-sm min-h-12 px-2" href="/issue?mode=prepare">สร้างรายการเบิก</Link>
 </nav>
    {issueResult && <IssueResultPanel result={issueResult} actorName={access.displayName} nextHref={product ? `/issue?product=${product.id}` : '/issue'}/>}
    {canIssue && <IssueScan/>}{params.error && <p className="error" role="alert">{params.error}</p>}
    {receiptProblem && <p className="notice" role="alert">{receiptProblem} · <Link href="/movements">ตรวจสอบประวัติการเคลื่อนไหว</Link></p>}
    {successReceipt && <section className="surface p-4 sm:p-6 grid gap-3" aria-label="ผลการเบิกออกสำเร็จ" role="status">
      <h2 className="text-xl font-extrabold text-emerald-800">✓ เบิกออกสำเร็จ</h2>
      <div>
        <p className="font-bold">{successReceipt.line.productName}</p>
        <p className="muted text-sm">{successReceipt.line.productCode}{successReceipt.line.ref ? ' · REF ' + successReceipt.line.ref : ''}</p>
        <p className="text-sm mt-1">LOT {successReceipt.line.lotNumber} · {successReceipt.line.location}</p>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        <div className="rounded-lg bg-surface-2 p-3"><p className="muted text-xs">เบิกออก</p><strong className="text-xl tabular-nums">{Math.abs(successReceipt.line.delta).toLocaleString('th-TH')} {unitLabel(successReceipt.line.unit)}</strong></div>
        <div className="rounded-lg bg-surface-2 p-3"><p className="muted text-xs">คงเหลือในคลัง (ทุก LOT)</p><strong className="text-xl tabular-nums">{successReceipt.stockTotal.toLocaleString('th-TH')} {unitLabel(successReceipt.line.unit)}</strong></div>
        <div className="rounded-lg bg-surface-2 p-3 col-span-2 sm:col-span-1"><p className="muted text-xs">LOT/ตำแหน่งที่เบิกคงเหลือ</p><strong className="text-xl tabular-nums">{successReceipt.line.currentLotLocationBalance?.toLocaleString('th-TH') ?? '—'} {unitLabel(successReceipt.line.unit)}</strong></div>
      </div>
      <p className="text-sm">ผู้เบิก: <strong>{successReceipt.transaction.actorName ?? access.displayName}</strong></p>
      <p className="muted text-xs">{formatDateTimeBE(successReceipt.transaction.created_at)} · คงเหลือเป็นยอดปัจจุบันที่อ่านใหม่หลังยืนยัน</p>
    </section>}
    {error && <p className="error" role="alert">อ่าน LOT ไม่สำเร็จ: {userMessage(error)}</p>}
    <ProductPicker key={product?.id??'unselected'} path="/issue" warehouseCode={warehouse.code} products={products} selectedId={product?.id}/>
    {lotMissing && <p className="notice" role="status">LOT {scannedLot} จาก Barcode ไม่มียอดคงเหลือในคลังนี้ · เลือก LOT ที่มีอยู่ด้านล่าง</p>}{product && !error && (candidates.length ? canIssue ? <IssueForm key={`${product.id}:${scannedLot}`} productId={product.id} productCode={product.product_code} warehouseCode={warehouse.code} candidates={candidates} preferredLot={scannedLot} submissionKey={randomUUID()}/> : <p className="error">คุณมีสิทธิ์ดูอย่างเดียวในคลังนี้</p> : <p className="notice">ไม่มี LOT ที่ยังไม่หมดอายุและมียอดคงเหลือสำหรับน้ำยานี้</p>)}
  </main>;
}
