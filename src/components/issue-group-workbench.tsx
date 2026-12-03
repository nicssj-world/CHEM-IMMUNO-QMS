'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowDown, Check, ClipboardList, Plus, Save, ScanLine, Trash2 } from 'lucide-react';
import { BarcodeScanner } from './barcode-scanner';
import { resolveProductScan } from '@/app/actions/scanner';
import { scanBatchFields } from '@/lib/barcode';
import { createIssueGroup, deleteIssueGroup, editIssueGroup, saveIssueDraft } from '@/app/actions/issue-groups';
import { SearchInput } from './search-input';
import { searchReagents } from '@/lib/reagent-search';
import Link from 'next/link';
import { mergeIssueLine, firstIssueFefoLot, canSelectIssueCandidate, validateIssueCart, latestIssueDraft, type IssueDraft, type IssueEdit, type IssueCartLine } from '@/lib/issue-cart';
import { IssuePrepareCatalog, type IssueWarehouse } from './issue-prepare-catalog';
import { IssueQuantityStepper } from './issue-quantity-stepper';

export type IssueProduct={id:string;warehouse_id:number;product_code:string;display_name:string};
export type IssueCandidate={warehouse_id:number;product_id:string;lot_id:string;lot_number:string;expiry_date:string;location_id:string;location_code:string;balance:number;selectable?:boolean};
export type OpenGroup={id:string;status:string;created_at:string;line_count:number;done_count:number};
const purposes=[['Routine','Routine'],['QC','QC'],['Calibration','Calibration'],['Verification/Validation','Verification / Validation'],['Repeat/Troubleshooting','Repeat / Troubleshooting'],['Waste','Waste'],['Other','Other']];
const date=(x:string)=>{const [y,m,d]=x.split('-');return [d,m,y].join('/');};


/** Multi-item issue and planned warehouse picking share the same editor, never the legacy single-item form. */
export function IssueGroupWorkbench({mode,products,candidates,warehouses,openGroups,groupPage,groupTotal,groupPageSize,userId,initialDraft,draftError,edit}:{userId:string;initialDraft:IssueDraft|null;draftError:boolean;edit:IssueEdit|null;mode:'batch'|'prepare';products:IssueProduct[];candidates:IssueCandidate[];warehouses:IssueWarehouse[];openGroups:OpenGroup[];groupPage:number;groupTotal:number;groupPageSize:number;}) {
 const router=useRouter();
 const storageKey='ci-issue-v2-'+userId+'-'+mode;
 const [draftStatus,setDraftStatus]=useState('');
 const [submitError,setSubmitError]=useState('');
 const lastDraft=useRef('');
 const [savingDraft,startSaveDraft]=useTransition();
 const [search,setSearch]=useState('');
 const [chosen,setChosen]=useState('');
 const [choice,setChoice]=useState('');
 const [amount,setAmount]=useState('1');
 const [reason,setReason]=useState('');
 const [lines,setLines]=useState<IssueCartLine[]>(edit?.lines??initialDraft?.lines??[]);
 const [purpose,setPurpose]=useState(edit?.purpose??initialDraft?.purpose??'Routine');
 const [review,setReview]=useState(false);
 const [editor,setEditor]=useState(false);
 const [busy,startTransition]=useTransition();
 const [message,setMessage]=useState('');
 const [clientKey,setClientKey]=useState(initialDraft?.clientKey??'');
 const [hydrated,setHydrated]=useState(false);
 const [showLists,setShowLists]=useState(true);
 const [deleteTarget,setDeleteTarget]=useState<OpenGroup|null>(null);
 const [deleteError,setDeleteError]=useState('');
 const [deleteBusy,startDelete]=useTransition();
 const pageCount=Math.max(1,Math.ceil(groupTotal/groupPageSize));
 const today=new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Bangkok'});
 const product=products.find(x=>x.id===chosen);
 const lots=candidates.filter(x=>x.product_id===chosen).sort((a,b)=>a.expiry_date.localeCompare(b.expiry_date)||a.lot_number.localeCompare(b.lot_number));
 const selected=lots.find(x=>x.lot_id+':'+x.location_id===choice);
 const firstFefo=firstIssueFefoLot(lots,today);
 const isFefo=Boolean(selected&&firstFefo?.lot_id===selected.lot_id);
 const filtered=searchReagents(products,search);
 const units=lines.reduce((s,x)=>s+x.quantity,0);
 const groupedSelected=new Map<string,IssueCartLine[]>();
 if(mode==='prepare')for(const line of lines){
   const group=groupedSelected.get(line.product_id)??[];
   group.push(line);
   groupedSelected.set(line.product_id,group);
 }

 const validations=validateIssueCart(lines,candidates,today);
 const validationByLine=new Map(validations.map(x=>[x.line,x]));
 const invalidCount=validations.filter(x=>x.error).length;
 const canSubmit=hydrated&&Boolean(clientKey)&&lines.length>0&&lines.length<=100&&invalidCount===0;
 function updateCartLine(line:IssueCartLine,change:Partial<IssueCartLine>){
   setLines(old=>old.map(x=>x===line?{...x,...change}:x));
 }
 function lineFeedback(line:IssueCartLine){
   const result=validationByLine.get(line);
   if(!result)return null;
   return <div className="grid gap-1 mt-1">
     {result.balance!==null&&<p className="muted text-xs">คงเหลือ {result.balance.toLocaleString('th-TH')} ชิ้น</p>}
     {result.error&&<p role="alert" className="text-rose-700 text-xs font-semibold break-words">{result.error}</p>}
     {result.needsReason&&!review&&<label className="grid gap-1 text-xs text-amber-800">เหตุผลที่ไม่ใช้ LOT ตาม FEFO *
       <input className="input w-full min-w-0 min-h-11 text-base" value={line.override_reason??''} maxLength={500}
        onChange={e=>updateCartLine(line,{override_reason:e.target.value})} aria-invalid={!line.override_reason?.trim()||undefined}/></label>}
   </div>;
 }
 // Component key scopes the initial load to one user, mode and edit target.
 const [initialState]=useState(()=>({draft:initialDraft,edit,products}));
 useEffect(()=>{
   let cancelled=false;
   queueMicrotask(()=>{
     if(cancelled)return;
     if(initialState.edit){setClientKey(crypto.randomUUID());setHydrated(true);return;}
     let local:IssueDraft|null=null;
     try{const raw=localStorage.getItem(storageKey);if(raw)local=JSON.parse(raw) as IssueDraft;}catch{}
     const saved=latestIssueDraft(local,initialState.draft);
     if(saved&&Array.isArray(saved.lines)){
       const restored=saved.lines.filter(x=>initialState.products.some(p=>p.id===x.product_id));
       const restoredPurpose=saved.purpose||'Routine';
       const restoredKey=saved.clientKey||crypto.randomUUID();
       lastDraft.current=JSON.stringify({lines:restored,purpose:restoredPurpose,clientKey:restoredKey});
       setLines(restored);setPurpose(restoredPurpose);setClientKey(restoredKey);
       if(initialState.draft)setDraftStatus('มีฉบับร่างที่บันทึกไว้');
     }else setClientKey(crypto.randomUUID());
     setHydrated(true);
   });
   return ()=>{cancelled=true;};
 },[storageKey,initialState]);
 useEffect(()=>{
   if(edit||!hydrated||!clientKey)return;
   const snapshot=JSON.stringify({lines,purpose,clientKey});
   if(lastDraft.current===snapshot)return;
   lastDraft.current=snapshot;
   try{localStorage.setItem(storageKey,JSON.stringify({lines,purpose,clientKey,savedAt:new Date().toISOString()}));}catch{}
 },[edit,storageKey,lines,purpose,clientKey,hydrated]);
 function saveDraft(){
   if(edit||!hydrated||savingDraft||busy)return;
   const draft={lines,purpose,clientKey,savedAt:new Date().toISOString()};
   setDraftStatus('');
   try{localStorage.setItem(storageKey,JSON.stringify(draft));}catch{}
   startSaveDraft(async()=>{
     const result=await saveIssueDraft(draft);
     if(!result.ok){setDraftStatus(result.message);return;}
     setDraftStatus('บันทึกร่างสำเร็จ · '+new Date(result.savedAt).toLocaleTimeString('th-TH',{hour:'2-digit',minute:'2-digit'}));
   });
 }
 function jumpToSubmit(){
   document.getElementById('issue-submit-actions')?.scrollIntoView({behavior:'smooth',block:'center'});
 }
 function confirmDelete(){
   if(!deleteTarget||deleteBusy)return;
   const id=deleteTarget.id;
   setDeleteError('');
   startDelete(async()=>{
     const result=await deleteIssueGroup(id);
     if(!result.ok){setDeleteError(result.message);return;}
     setDeleteTarget(null);
     if(openGroups.length===1&&groupPage>1){
       router.replace('/issue?mode=prepare&page='+String(groupPage-1));
     }else{
       router.refresh();
     }
   });
 }
 function selectProduct(p:IssueProduct, scannedLot=''){
   const available=candidates.filter(x=>x.product_id===p.id).sort((a,b)=>a.expiry_date.localeCompare(b.expiry_date));
   setChosen(p.id);
   setSearch(p.product_code+' · '+p.display_name);
   const matches=scannedLot?available.filter(x=>x.lot_number.trim().toUpperCase()===scannedLot.trim().toUpperCase()):[];
   const next=matches.length===1?matches[0]:scannedLot?undefined:firstIssueFefoLot(available,today);
   setChoice(next?next.lot_id+':'+next.location_id:'');
   setAmount('1');setReason('');setEditor(true);
   setMessage(scannedLot&&!next?(matches.length>1?'LOT อยู่หลายตำแหน่ง กรุณาเลือกตำแหน่งจริง':'LOT ที่สแกนไม่พบยอดคงเหลือ กรุณาตรวจสอบและเลือกเอง'):'');
 }
 async function onScan(raw:string,symbology:string){
   if(editor){setMessage('ตรวจรายการที่สแกนไว้ก่อนเพิ่มรายการถัดไป');return;}
   setMessage('กำลังตรวจ Barcode…');
   try{
    const result=await resolveProductScan(raw,symbology);
    if(!result.product){setMessage(result.message??'ไม่พบสินค้าในทะเบียน');return;}
    const p=products.find(x=>x.id===result.product?.id);
    if(!p){setMessage('สินค้านี้ไม่มีสิทธิ์เบิกในคลังของคุณ');return;}
    const lot=scanBatchFields(result.parsed).lot??'';
    selectProduct(p,lot);
   }catch(e){setMessage(e instanceof Error?e.message:'ไม่สามารถอ่าน Barcode ได้');}
 }
 function addItem(){
   if(!product||!selected){setMessage('เลือกน้ำยาและ LOT ที่จะเบิก');return;}
   if(!canSelectIssueCandidate(selected,today)){setMessage('LOT นี้ไม่พร้อมเบิก กรุณาเลือก LOT อื่น');return;}
   const qty=Number(amount);
   if(!Number.isSafeInteger(qty)||qty<1){setMessage('จำนวนต้องเป็นจำนวนเต็มบวก');return;}
   if(!isFefo&&!reason.trim()){setMessage('กรุณาระบุเหตุผลที่ไม่ใช้ LOT ตาม FEFO');return;}
   try{
    const next:IssueCartLine={
     product_id:product.id,product_code:product.product_code,product_name:product.display_name,warehouse_id:product.warehouse_id,
     lot_id:selected.lot_id,lot_number:selected.lot_number,location_id:selected.location_id,
     location_code:selected.location_code,expiry_date:selected.expiry_date,
     quantity:qty,balance:Number(selected.balance),override_reason:!isFefo?reason.trim():''
    };
    setLines(old=>mergeIssueLine(old,next));
    setEditor(false);setChosen('');setSearch('');setChoice('');setAmount('1');setReason('');
    setMessage('เพิ่มรายการแล้ว · '+(mode==='batch'?'สแกนรายการต่อไปได้ทันที':'ค้นหาและเพิ่มรายการต่อไปได้'));
   }catch(e){setMessage(e instanceof Error?e.message:'เพิ่มรายการไม่ได้');}
 }
 function submit(){
   if(!canSubmit||busy||savingDraft)return;
   setMessage('');setSubmitError('');
   startTransition(async()=>{
    const input={client_key:clientKey,purpose,lines:lines.map(x=>({
     product_id:x.product_id,lot_id:x.lot_id,location_id:x.location_id,quantity:x.quantity,override_reason:x.override_reason||null
    }))};
    const res=edit?await editIssueGroup(edit.id,edit.updatedAt,input):await createIssueGroup(input,mode==='batch');
    if(!res.ok){setSubmitError(res.message);return;}
    if(!edit){try{localStorage.removeItem(storageKey);}catch{}}
    router.push('/issue/groups/'+res.id);
    router.refresh();
   });
 }
 return <div className={'grid gap-5 '+(mode==='prepare'?'pb-24':'')}>
   {edit&&<div className="notice grid gap-2"><strong>แก้ไขรายการเบิก #{edit.id.slice(0,8).toUpperCase()}</strong>
    <p className="text-sm">เพิ่ม ลบ หรือแก้จำนวนได้ รายการที่เปลี่ยนจำนวนต้องยืนยันการหยิบใหม่ หากนำรายการที่หยิบแล้วออก ให้นำของกลับเข้าที่เดิม</p>
    <Link className="button secondary" href={'/issue/groups/'+edit.id}>ยกเลิกการแก้ไข</Link></div>}
   {mode==='prepare'&&draftError&&!edit&&<p className="error">โหลดฉบับร่างจากฐานข้อมูลไม่สำเร็จ · ตรวจสอบการเชื่อมต่อ</p>}
   {mode==='prepare'&&<div className="fixed bottom-[4.5rem] left-0 right-0 z-30 border-t border-line bg-white/95 backdrop-blur p-2 sm:px-4">
    <div className={'mx-auto max-w-[1050px] grid gap-2 '+(edit?'grid-cols-1':'grid-cols-2')}>
     {!edit&&<button type="button" className="button secondary ci-issue-toolbar-action" disabled={!hydrated||savingDraft||busy} onClick={saveDraft}><Save size={18} aria-hidden/>{savingDraft?'กำลังบันทึก…':'บันทึกร่าง'}</button>}
     <button type="button" className="button ci-issue-toolbar-action" onClick={jumpToSubmit}><ArrowDown size={18} aria-hidden/>{edit?'บันทึกการแก้ไข':'สร้างใบเบิก'}</button>
    </div>
    {!edit&&draftStatus&&<p role="status" className="text-center text-xs mt-1">{draftStatus}</p>}
   </div>}
   <section className="surface p-4 sm:p-6 grid gap-3">
     <div className="flex flex-wrap items-center gap-2">
       {mode==='batch'?<ScanLine size={22} aria-hidden/>:<ClipboardList size={22} aria-hidden/>}
       <h2 className="text-lg font-bold">{mode==='batch'?'สแกนเบิกหลายรายการ':edit?'แก้ไขรายการเบิก':'สร้างรายการเบิกล่วงหน้า'}</h2>
     </div>
     <p className="muted text-sm">{mode==='batch'?'สแกนและเพิ่มจำนวนทีละรายการ ระบบยังไม่ตัด Stock จนกว่าจะตรวจสรุปและยืนยัน':'ขยายตาราง CHEM หรือ IMMUNO ติ๊ก LOT ที่ต้องการและกรอกจำนวน แล้วสร้าง Checklist สำหรับเดินไปหยิบในคลัง'}</p>
     {mode==='batch'&&!review&&<BarcodeScanner onScan={onScan} continuous />}
     {!review && (mode==='prepare'
       ? <IssuePrepareCatalog warehouses={warehouses} products={products} candidates={candidates}
           lines={lines} onChange={setLines}/>
       : <>
       <SearchInput label="ค้นหาน้ำยา / REF แบบ Realtime" placeholder="พิมพ์ชื่อสินค้า หรือ REF"
         value={search} onChange={value=>{setSearch(value);setChosen('');setEditor(false);}}/>
       {search.trim()&&!chosen&&<div className="max-h-60 overflow-y-auto rounded-xl border border-line" role="listbox" aria-label="ผลค้นหาน้ำยา">
         {filtered.map(p=><button type="button" key={p.id} className="block w-full text-left p-3 border-b border-line last:border-0 hover:bg-surface-2"
          onClick={()=>selectProduct(p)}><strong className="block">{p.product_code}</strong><span className="muted text-sm">{p.display_name}</span></button>)}
         {!filtered.length&&<p className="p-3 muted">ไม่พบรายการ กรุณาตรวจคำค้นหา</p>}
       </div>}
       {editor&&product&&<div className="rounded-2xl border-2 border-teal-600 bg-surface-2 p-4 grid gap-3" role="region" aria-label="เพิ่มรายการเบิก">
        <div className="flex items-start justify-between gap-2"><div><strong>{product.product_code}</strong><p className="muted text-sm">{product.display_name}</p></div>
         <button className="button secondary text-sm" type="button" onClick={()=>setEditor(false)}>ยกเลิก</button></div>
        <label className="field">LOT / EXP / ที่จัดเก็บ
         <select className="input" value={choice} onChange={e=>{setChoice(e.target.value);setReason('');}}>
          <option value="">เลือก LOT</option>
          {lots.map(x=><option key={x.lot_id+':'+x.location_id} value={x.lot_id+':'+x.location_id} disabled={!canSelectIssueCandidate(x,today)}>
            {x.lot_number} · EXP {date(x.expiry_date)} · {x.location_code} · คงเหลือ {x.balance}{firstFefo?.lot_id===x.lot_id?' · FEFO':''}
          </option>)}
         </select></label>
        {selected&&<div className="grid grid-cols-2 gap-2 text-sm"><p>คงเหลือ LOT นี้ <strong>{selected.balance}</strong></p>
         <p className={isFefo?'text-emerald-700':'text-amber-700 font-semibold'}>{isFefo?'✓ แนะนำตาม FEFO':'⚠ ไม่ใช่ LOT FEFO'}</p></div>}
        <label className="field">จำนวนที่จะเบิก
          <IssueQuantityStepper value={amount} max={selected?.balance} onChange={setAmount}/></label>
        {selected&&!isFefo&&<label className="field">เหตุผลที่เลือก LOT อื่น <span className="text-red-700">*</span>
         <textarea className="input min-h-20" value={reason} onChange={e=>setReason(e.target.value)} maxLength={500}
         placeholder="ระบุเหตุผลสั้น ๆ" required/></label>}
        <button type="button" className="button min-h-12" onClick={addItem} disabled={!selected}><Plus size={18} aria-hidden/> เพิ่มเข้ารายการ</button>
       </div>}

       </>)}
     {message&&<p role="status" className="notice text-sm">{message}</p>}
   </section>
   <section className="surface p-4 sm:p-6 grid gap-3">
     <div className="flex flex-wrap items-baseline justify-between gap-2">
       <h2 className="font-bold text-lg">{review?'ตรวจสอบสรุปรายการก่อนเบิก':mode==='prepare'?'รายการที่เลือก':'รายการที่เพิ่มแล้ว'}</h2>
       <span className="muted text-sm">{lines.length} รายการ · {units.toLocaleString('th-TH')} ชิ้น</span>
     </div>
     {!lines.length&&<p className="muted text-sm py-5 text-center">ยังไม่มีรายการ · เริ่มจากสแกนหรือค้นหาสินค้าด้านบน</p>}
     <div className="grid gap-2">
      {mode==='prepare' ? [...groupedSelected.entries()].map(([productId, entries]) =>
       <section key={productId} className="rounded-xl border border-line overflow-hidden">
        <div className="bg-surface-2 px-3 py-2.5 flex items-start justify-between gap-3">
         <div className="min-w-0">
          <strong className="block text-sm">{entries[0].product_code} · {entries[0].product_name}</strong>
          <span className="muted text-xs">{new Set(entries.map(item=>item.lot_id)).size} LOT · {entries.length} ตำแหน่ง</span>
         </div>
         <strong className="text-sm text-right shrink-0">{entries.reduce((n,item)=>n+item.quantity,0)} ชิ้น</strong>
        </div>
        <div className="divide-y divide-line">
         {entries.map(line=><div key={line.lot_id+':'+line.location_id}
            className={'px-3 py-2 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 '+(validationByLine.get(line)?.error?'bg-rose-50':'')}>
          <div className="min-w-0 text-sm">
           <strong>LOT {line.lot_number}</strong>
           <p className="muted text-xs">EXP {date(line.expiry_date)} · {line.location_code}</p>
           {lineFeedback(line)}
          </div>
          <div className="flex items-center justify-between gap-2 shrink-0">
           <IssueQuantityStepper value={line.quantity} max={validationByLine.get(line)?.balance??undefined}
              onChange={value=>updateCartLine(line,{quantity:Number(value)})}/>
           <button type="button" className="button danger-outline min-h-11 min-w-11 p-2"
             aria-label={'ลบ '+line.product_code+' LOT '+line.lot_number+' จาก '+line.location_code}
             onClick={()=>setLines(old=>old.filter(x=>x!==line))}>
             <Trash2 size={17} aria-hidden/>
           </button>
          </div>
         </div>)}
        </div>
       </section>)
       : lines.map((l,i)=><article key={l.lot_id+':'+l.location_id}
      className="rounded-xl border border-line p-3 grid gap-2">
       <div className="flex items-start justify-between gap-2"><div className="min-w-0"><strong>{i+1}. {l.product_code} · {l.product_name}</strong>
       <p className="muted text-xs">LOT {l.lot_number} · EXP {date(l.expiry_date)} · {l.location_code}</p>
       {lineFeedback(l)}</div>
       {!review&&<button type="button" className="button danger-outline px-2" aria-label={'ลบ '+l.product_code}
        onClick={()=>setLines(old=>old.filter(x=>x!==l))}><Trash2 size={18} aria-hidden/></button>}</div>
       {review?<p className="font-bold text-right">{l.quantity} ชิ้น</p>:<label className="flex justify-between gap-3 items-center text-sm">จำนวน
        <IssueQuantityStepper max={validationByLine.get(l)?.balance??undefined} value={l.quantity}
         onChange={value=>setLines(old=>old.map((x,k)=>k===i?{...x,quantity:Number(value)}:x))}/></label>}
     </article>)}
     </div>
     <label className="field">วัตถุประสงค์ของรายการ
       <select className="input" value={purpose} onChange={e=>setPurpose(e.target.value)} disabled={review}>
        {purposes.map(([val,name])=><option value={val} key={val}>{name}</option>)}</select></label>
     <div id="issue-submit-actions" className="scroll-mb-40 bg-white/95 rounded-xl border border-line p-3 grid gap-2 shadow-sm">
       {mode==='prepare'?
         <button type="button" disabled={!canSubmit||busy||savingDraft} className="button min-h-12" onClick={submit}>
           <Check size={18} aria-hidden/> {busy?'กำลังบันทึก…':edit?'บันทึกการแก้ไข':'สร้างรายการเบิก / Checklist'}
         </button>
       :!review?<button type="button" disabled={!canSubmit} className="button min-h-12" onClick={()=>setReview(true)}>
         <Check size={18} aria-hidden/> ตรวจสอบสรุปรายการเบิก</button>
       :<div className="grid grid-cols-2 gap-2">
         <button type="button" className="button secondary min-h-12" onClick={()=>setReview(false)} disabled={busy}>ย้อนกลับแก้ไข</button>
         <button type="button" className="button min-h-12" onClick={submit} disabled={!canSubmit||busy}>
           {busy?'กำลังบันทึก…':'ยืนยันเบิกออก'}</button></div>}
       <p className="muted text-xs text-center">{mode==='batch'?'ตัด Stock จริงเมื่อกดยืนยันเบิกออกเท่านั้น':'สร้างรายการแล้วยังไม่ตัด Stock · ตัดเมื่อหยิบครบและปิดรายการ'}</p>
       {invalidCount>0&&<p role="alert" className="text-xs text-rose-700 font-semibold text-center">กรุณาแก้ไขรายการที่มีปัญหา {invalidCount} รายการ</p>}
       {submitError&&<p role="alert" className="text-sm text-rose-700 text-center">{submitError}</p>}
       {lines.length>100&&<p role="alert" className="text-xs text-rose-700 text-center">เลือกได้สูงสุด 100 รายการ</p>}
     </div>
   </section>
   {mode==='prepare'&&!edit&&<section className="surface p-4 sm:p-6 grid gap-3">
     <button type="button" className="flex w-full justify-between items-center text-left" onClick={()=>setShowLists(x=>!x)}
       aria-expanded={showLists}>
       <h2 className="font-bold">รายการเบิกที่ยังไม่ปิด ({groupTotal})</h2><span className="muted">{showLists?'ซ่อน':'แสดง'}</span></button>
     {showLists&&<div className="grid gap-3">
       {deleteTarget&&<div className="rounded-xl border border-rose-300 bg-rose-50 p-4 grid gap-3" role="alertdialog"
           aria-label="ยืนยันลบรายการเบิก" aria-describedby="issue-delete-note">
         <div><strong className="text-rose-800">ลบรายการ #{deleteTarget.id.slice(0,8).toUpperCase()}?</strong>
         <p id="issue-delete-note" className="text-sm mt-1">ลบ Checklist และรายการเตรียมเบิกนี้โดยถาวร ไม่กระทบ Stock เนื่องจากยังไม่ได้ปิดรายการ</p></div>
         {deleteError&&<p className="error" role="alert">{deleteError}</p>}
         <div className="flex flex-wrap gap-2">
           <button type="button" className="button danger min-h-11" disabled={deleteBusy} onClick={confirmDelete}>
             <Trash2 size={17} aria-hidden/>{deleteBusy?'กำลังลบ…':'ยืนยันลบรายการ'}</button>
           <button type="button" className="button secondary min-h-11" disabled={deleteBusy}
             onClick={()=>{setDeleteTarget(null);setDeleteError('');}}>กลับ</button>
         </div>
       </div>}
       {openGroups.map(x=><article key={x.id} className="rounded-xl border border-line p-3 flex items-center gap-2">
         <Link href={'/issue/groups/'+x.id} className="min-w-0 flex-1 rounded-lg px-1 py-2 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-teal-700"
           aria-label={'เปิดรายการเบิก '+x.id.slice(0,8)}>
           <strong>รายการ #{x.id.slice(0,8).toUpperCase()}</strong>
           <span className="ml-2 text-sm muted">{x.status==='picking'?'กำลังหยิบ':'รอหยิบ'}</span>
           <p className="muted text-sm">{x.done_count}/{x.line_count} รายการ · {new Date(x.created_at).toLocaleString('th-TH')}</p>
         </Link>
         <Link className="button secondary min-h-11 px-2 text-sm" href={'/issue?mode=prepare&edit='+x.id}>แก้ไข</Link>
         <button type="button" className="min-h-11 min-w-11 px-3 rounded-lg danger-outline font-semibold flex items-center gap-2 justify-center"
           aria-label={'ลบรายการเบิก '+x.id.slice(0,8)} onClick={()=>{setDeleteTarget(x);setDeleteError('');}}>
           <Trash2 size={17} aria-hidden/><span className="hidden sm:inline">ลบ</span>
         </button>
       </article>)}
       {!openGroups.length&&<p className="muted text-sm">ไม่มีรายการที่รอหยิบในหน้านี้</p>}
       {groupTotal>groupPageSize&&<nav className="flex flex-wrap items-center justify-between gap-2" aria-label="หน้ารายการเบิก">
         <span className="muted text-sm">หน้า {groupPage} / {pageCount} · แสดงครั้งละ {groupPageSize} รายการ</span>
         <div className="flex gap-2">
           {groupPage>1?<Link className="button secondary min-h-11" href={'/issue?mode=prepare&page='+(groupPage-1)}>ก่อนหน้า</Link>
           :<span className="button secondary opacity-40" aria-disabled="true">ก่อนหน้า</span>}
           {groupPage<pageCount?<Link className="button secondary min-h-11" href={'/issue?mode=prepare&page='+(groupPage+1)}>ถัดไป</Link>
           :<span className="button secondary opacity-40" aria-disabled="true">ถัดไป</span>}
         </div>
       </nav>}
     </div>}
   </section>}
 </div>;
}
