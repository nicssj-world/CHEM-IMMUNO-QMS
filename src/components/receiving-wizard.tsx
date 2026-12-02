'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import Image from 'next/image';
import { createClient as createStorageClient } from '@supabase/supabase-js';
import { BarcodeScanner, type ScanFeedback } from './barcode-scanner';
import { ScanLine, X } from 'lucide-react';
import { invoiceNumberFromScan } from '@/lib/invoice-barcode';
import { InvoiceReagentPicker } from './invoice-reagent-picker';
import { ReceiveExcelImport } from './receive-excel-import';
import { supplierChecklistError } from '@/lib/supplier-bill-import';
import { IntegerQuantityInput } from './integer-quantity-input';
import { ReceiptAssessmentFields } from './receipt-assessment-fields';
import { assessmentError, type AssessmentInput } from '@/lib/receipt-assessment';
import { resolveProductScan, checkLotExpiryConflict, proposeScanMapping, registerInvoiceAttachment, type ProductScan } from '@/app/actions/scanner';
import { preselectLocation } from '@/lib/receive-location';
import { createReceivingWizardDraft, saveReceivingWizardDraft, finalizeReceivingWizard } from '@/app/actions/receiving-wizard';
import { wizardHeaderError, wizardLineError, wizardTotals, restoreWizardAssessment, appendWizardScan,
  importedLinesForFinalization, type WizardDraft, type WizardHeader, type WizardLine, type WizardLot, type WizardLocation, type WizardProduct } from '@/lib/receiving-wizard';
import { scannedReceivingDefaults } from '@/lib/receiving-scan-defaults';
import { ScanIntakeGate } from '@/lib/scan-intake-gate';
import { userMessage } from '@/lib/messages';

type Vendor = { id: string; name: string };
type RecentInvoice = {id:string; invoice_number:string;invoice_date:string;status:string;vendor_id:string};
type RecentDraft = {id:string;invoice_number:string;invoice_date:string;vendor_id:string;step:number;updated_at:string};
type ScanReview = {raw:string;parsed:ProductScan['parsed'];productId:string;lot:string;expiry:string;quantity:string;locationId:string;};
const scanFailureMessage = {
  invalid:'กรุณาตรวจ LOT วันหมดอายุ จำนวน และตำแหน่งให้ครบ',
  capacity:'จำนวนรับจริงต่อ Product เกินขีดจำกัด 1,000,000 หน่วย',
  'lot-expiry-conflict':'LOT เดียวกันมีวันหมดอายุไม่ตรงกับร่างเดิม',
  review:'มี LOT ที่กรอกค้างไว้ · กรุณาตรวจและบันทึกให้ครบก่อนสแกนเพิ่ม',
} as const;

// Temporary client-only handoff for the initial draft URL remount. Never written to DB.
type EvidenceHandoff={file:File;previewUrl:string|null};
const pendingEvidenceOnDraftNavigation=new Map<string,EvidenceHandoff>();
const TITLES=['ข้อมูล Invoice','รับเข้าน้ำยา','ตรวจสอบข้อมูล','ประเมินและยืนยัน'];
function completedInvoiceNavigationUrl(invoiceId:string):string {
  // Called only after an explicit confirmation, never during React rendering.
  return '/receive?invoice='+encodeURIComponent(invoiceId)+
    '&saved='+encodeURIComponent('ยืนยันรับน้ำยาเรียบร้อย')+'&at='+Date.now().toString(36);
}
const initialHeader={vendorId:'',invoiceNumber:'',invoiceDate:'',poNumber:''};
const makeLot=(locationId=''):WizardLot=>({id:crypto.randomUUID(),quantity:'',lot:'',expiry:'',locationId});
const makeLine=(productId:string,locationId=''):WizardLine=>({
  id:crypto.randomUUID(),productId,orderedQuantity:'',packages:[makeLot(locationId)],
});

export function ReceivingWizard({vendors,products,locations,initialDraft,recentInvoices,recentDrafts,recentLocationByProduct={},canAddVendor=false,locationManageHref,supervisedWarehouses=[],deliveryLocked=false}:{
  vendors:Vendor[];products:WizardProduct[];locations:WizardLocation[];
  initialDraft?:WizardDraft|null;recentInvoices:RecentInvoice[];recentDrafts:RecentDraft[];
  recentLocationByProduct?:Record<string,string>;canAddVendor?:boolean;locationManageHref?:string;
  supervisedWarehouses?:{id:number;code:string}[];deliveryLocked?:boolean;
}) {
  const router=useRouter();
  const [step,setStep]=useState(initialDraft ? Math.min(4,Math.max(2,initialDraft.step)) : 1);
  const [draftId,setDraftId]=useState(initialDraft?.id ?? '');
  const [header,setHeader]=useState<WizardHeader>(initialDraft
    ? {vendorId:initialDraft.vendor_id,invoiceNumber:initialDraft.invoice_number,invoiceDate:initialDraft.invoice_date,poNumber:initialDraft.po_number??''}
    : initialHeader);
  const [lines,setLines]=useState<WizardLine[]>(initialDraft?.lines ?? []);
  const linesRef=useRef(lines);
  function setWizardLines(next:WizardLine[]|((old:WizardLine[])=>WizardLine[])) {
    const updated=typeof next==='function'?next(linesRef.current):next;
    linesRef.current=updated;
    setLines(updated);
  }
  const [assessment,setAssessment]=useState<AssessmentInput>(restoreWizardAssessment(initialDraft?.assessment));
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [pending,startTransition]=useTransition();
  const [invoiceScannerOpen,setInvoiceScannerOpen]=useState(false);
  const [invoiceScanStatus,setInvoiceScanStatus]=useState('');
  const [invoiceFeedback,setInvoiceFeedback]=useState<ScanFeedback|null>(null);
  const invoiceScanSequence=useRef(0);
  const invoiceNumberInput=useRef<HTMLInputElement>(null);
  const [scanFeedback,setScanFeedback]=useState<ScanFeedback|null>(null);
  const scanFeedbackId=useRef(0);
  const [scanReview,setScanReview]=useState<ScanReview|null>(null);
  const scanQuantityRef=useRef<HTMLInputElement>(null);
  const [scanBusy,setScanBusy]=useState(false);
  const scanGate=useRef(new ScanIntakeGate());
  const scanReviewOpen=Boolean(scanReview);
  useEffect(()=>{
    if(!scanReviewOpen)return;
    const previousOverflow=document.body.style.overflow;
    document.body.style.overflow='hidden';
    scanQuantityRef.current?.focus();
    const onKeyDown=(event:KeyboardEvent)=>{
      if(event.key==='Escape' && !scanBusy){
        event.preventDefault();
        scanGate.current.completeReview();
        setScanReview(null);
        setError('');
      }
    };
    document.addEventListener('keydown',onKeyDown);
    return ()=>{
      document.removeEventListener('keydown',onKeyDown);
      document.body.style.overflow=previousOverflow;
    };
  },[scanReviewOpen,scanBusy]);
  const [locationPath,setLocationPath]=useState<string|null>(null);
  const [sessionLocationId,setSessionLocationId]=useState('');
  // Keep the exact selected file and its preview URL across the keyed draft
  // remount. The previous wizard passes ownership of the URL to this instance.
  const [selectedEvidence,setSelectedEvidence]=useState<File|null>(()=>
    initialDraft?.id ? pendingEvidenceOnDraftNavigation.get(initialDraft.id)?.file ?? null : null);
  const [imagePreview,setImagePreview]=useState<string|null>(()=>
    initialDraft?.id ? pendingEvidenceOnDraftNavigation.get(initialDraft.id)?.previewUrl ?? null : null);
  const [completedInvoiceId,setCompletedInvoiceId]=useState('');
  const [evidenceBusy,setEvidenceBusy]=useState(false);
  const evidenceUrlRef=useRef<string|null>(imagePreview);
  useEffect(()=>{
    if(initialDraft?.id)pendingEvidenceOnDraftNavigation.delete(initialDraft.id);
  },[initialDraft?.id]);
  useEffect(()=>()=>{if(evidenceUrlRef.current)URL.revokeObjectURL(evidenceUrlRef.current);},[]);
  function chooseEvidence(file:File|null){
    if(file && (file.size>10*1024*1024 ||
       !(file.type.startsWith('image/') || file.type==='application/pdf'))){
      setError('เลือกภาพหรือ PDF ขนาดไม่เกิน 10 MB');
      return;
    }
    if(evidenceUrlRef.current)URL.revokeObjectURL(evidenceUrlRef.current);
    const nextUrl=file?.type.startsWith('image/')?URL.createObjectURL(file):null;
    evidenceUrlRef.current=nextUrl;
    setImagePreview(nextUrl);
    setSelectedEvidence(file);
    setError('');
  }
  async function uploadEvidenceToInvoice(invoiceId:string) {
    if(!selectedEvidence)return true;
    const firstProduct=productsById.get(linesRef.current[0]?.productId);
    if(!firstProduct)throw new Error('ไม่พบกลุ่มน้ำยาของ Invoice');
    const authorization=await registerInvoiceAttachment(invoiceId,firstProduct.warehouse_id,
      {type:selectedEvidence.type,size:selectedEvidence.size});
    const url=process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key=process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    if(!url||!key)throw new Error('ระบบจัดเก็บเอกสารยังไม่พร้อม');
    const storage=createStorageClient(url,key,{
      auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
    const {error:uploadError}=await storage.storage.from('ci-invoice-evidence')
      .uploadToSignedUrl(authorization.object_key,authorization.token,selectedEvidence,{contentType:selectedEvidence.type});
    if(uploadError)throw uploadError;
    return true;
  }
  function navigateCompleted(invoiceId:string){
    router.replace(completedInvoiceNavigationUrl(invoiceId));
    router.refresh();
  }
  async function retryEvidenceUpload(){
    if(!completedInvoiceId)return;
    setEvidenceBusy(true);
    try {await uploadEvidenceToInvoice(completedInvoiceId);navigateCompleted(completedInvoiceId);}
    catch(cause){setError('รับน้ำยาเข้าคลังสำเร็จแล้ว แต่แนบไฟล์ไม่สำเร็จ: '+
      userMessage(cause instanceof Error?cause.message:null,'โปรดลองใหม่'));}
    finally{setEvidenceBusy(false);}
  }
  const savedQueue=useRef<Promise<unknown>>(Promise.resolve());
  const sayScan=(tone:ScanFeedback['tone'],title:string,detail?:string)=>
    setScanFeedback({id:++scanFeedbackId.current,tone,title,detail});
  // Small, read-only catalogs supplied by the server. Keep render pure;
  // lookup maps do not carry state and do not change scan/stock decisions.
  const productsById=new Map(products.map(p=>[p.id,p]));
  const locationsById=new Map(locations.map(p=>[p.id,p]));
  const vendorsById=new Map(vendors.map(p=>[p.id,p]));
  const totals=wizardTotals(lines);
  const isImported=lines.some(line=>line.source==='supplier_excel');
  const verifiedReceived=lines.reduce((total,line)=>total+line.packages.reduce((count,pkg)=>
    count+((line.source!=='supplier_excel'||(pkg.verified&&!pkg.notReceived))?Number(pkg.quantity)||0:0),0),0);
  const importShortage=lines.some(line=>line.source==='supplier_excel' && line.packages.some(pkg=>
    pkg.notReceived||(pkg.verified&&Number(pkg.quantity)!==Number(pkg.expectedQuantity))));
  const checkedLots=lines.reduce((count,line)=>count+line.packages.filter(pkg=>
    line.source==='supplier_excel'&&(pkg.verified||pkg.notReceived)).length,0);

  function onInvoiceScan(raw:string,symbology:string) {
    const result=invoiceNumberFromScan(raw,symbology);
    if(!result.ok) {
      setInvoiceScanStatus(result.message);
      setInvoiceFeedback({id:++invoiceScanSequence.current,tone:'warn',title:'รหัสนี้ไม่ใช่เลข Invoice',detail:result.message});
      return;
    }
    setHeader(previous=>({...previous,invoiceNumber:result.invoiceNumber}));
    setInvoiceScanStatus('อ่านเลข Invoice สำเร็จ · กรุณาตรวจสอบเลขกับเอกสารก่อนกดถัดไป');
    setInvoiceFeedback(null);
    setError('');
    setInvoiceScannerOpen(false);
    invoiceNumberInput.current?.focus();
  }

  function alterLine(id:string,update:(line:WizardLine)=>WizardLine) {
    setWizardLines(current=>current.map(line=>line.id===id?update(line):line));
  }
  function alterLot(lineId:string,lotId:string,change:Partial<WizardLot>) {
    // Choosing the first Location for a manual LOT also arms continuous scanning.
    // Later per-LOT overrides must not silently change an explicit session choice.
    const chosenLocation=change.locationId;
    if(chosenLocation && locationsById.has(chosenLocation))
      setSessionLocationId(current=>current || chosenLocation);
    alterLine(lineId,line=>({...line,packages:line.packages.map(pkg=>{
      if(pkg.id!==lotId)return pkg;
      const recheck=line.source==='supplier_excel'&&
        ['lot','expiry','quantity','locationId'].some(key=>key in change);
      return {...pkg,...change,...(recheck?{verified:false,notReceived:false}:{})};
    })}));
  }
  function addProduct(productId:string) {
    if(!productId)return;
    if(lines.some(line=>line.productId===productId)){
      setNotice('น้ำยานี้อยู่ในรายการแล้ว · เพิ่ม LOT ในรายการเดิมได้');
      return;
    }
    if(lines.length>=250){setError('เพิ่มน้ำยาได้ไม่เกิน 250 รายการ');return;}
    const product=productsById.get(productId);
    if(!product)return;
    setWizardLines(old=>[makeLine(productId,suggestedLocation(productId)),...old]);
    setNotice('');
    setError('');
  }

  function suggestedLocation(productId:string):string {
    const product=productsById.get(productId);
    if(!product)return '';
    if(sessionLocationId && locationsById.has(sessionLocationId))return sessionLocationId;
    return preselectLocation(product.default_location_id,product.warehouse_id,locations,recentLocationByProduct[productId]);
  }
  function nextLotLocation(line:WizardLine):string {
    // Keep the explicit scanning Location; otherwise reuse this Product's
    // latest LOT before trying its registered default / receipt history.
    if(sessionLocationId && locationsById.has(sessionLocationId))return sessionLocationId;
    const previous=line.packages.find(pkg=>locationsById.has(pkg.locationId));
    return previous?.locationId ?? suggestedLocation(line.productId);
  }
  async function addScannedPackage(candidate:ScanReview,rememberLocation=false):Promise<boolean> {
    if(!candidate.productId||!productsById.has(candidate.productId)){
      sayScan('warn','ยังไม่ได้เลือกน้ำยา','เลือกน้ำยาจากทะเบียนก่อน');return false;
    }
    const merged=appendWizardScan(linesRef.current,candidate,()=>crypto.randomUUID());
    if(!merged.ok) {
      sayScan('warn','ตรวจรายละเอียด',scanFailureMessage[merged.reason]);
      setError(scanFailureMessage[merged.reason]);
      return false;
    }
    if(await checkLotExpiryConflict(candidate.productId,candidate.lot,candidate.expiry)) {
      setError('LOT นี้มีวันหมดอายุไม่ตรงกับ Stock เดิม');
      sayScan('warn','ตรวจสอบ LOT','วันหมดอายุขัดแย้งกับ Stock เดิม');
      return false;
    }
    setWizardLines(merged.lines);
    if(rememberLocation && candidate.locationId)
      setSessionLocationId(current=>current || candidate.locationId);
    setError('');
    setNotice('เพิ่มจำนวนรับจริงลงร่างแล้ว · กล้องพร้อมสแกนชิ้นถัดไป · ยังไม่เพิ่ม Stock');
    setScanReview(null);
    sayScan('ok',merged.merged?'เพิ่มจำนวนแล้ว · สแกนต่อได้':'เพิ่มรายการแล้ว · สแกนต่อได้',
      `${productsById.get(candidate.productId)?.product_code} · LOT ${candidate.lot} · ${candidate.quantity} หน่วย`);
    return true;
  }

  async function onScan(raw:string,symbology:string) {
    if(pending || !scanGate.current.begin())return;
    setScanBusy(true);
    setLocationPath(null);
    setError('');
    try {
      const scan=await resolveProductScan(raw,symbology);
      if(scan.locationQr) {
        setScanReview(null);
        setLocationPath(scan.locationQr.path);
        sayScan('warn','QR ตำแหน่งจัดเก็บ','นี่คือ QR Location ไม่ใช่ Barcode น้ำยา');
        return;
      }
      const product=scan.product?.id?productsById.get(scan.product.id):null;
      const locationId=product?suggestedLocation(product.id):'';
      const batch=scannedReceivingDefaults(scan.parsed,Boolean(product),Boolean(locationId));
      const candidate:ScanReview={
        raw,parsed:scan.parsed,productId:product?.id??'',
        lot:batch.lot,expiry:batch.expiry,quantity:'',
        locationId,
      };
      // ALWAYS require a quantity confirmation, including fully decoded GS1
      // symbols. No scan can silently add one unit to the draft.
      scanGate.current.requireReview();
      setScanReview(candidate);
      const detail=scan.message??(batch.requiresReview
        ? 'ตรวจ Product, LOT, วันหมดอายุและตำแหน่งก่อนระบุจำนวนรับจริง'
        : 'อ่านข้อมูลสำเร็จ · กรุณาระบุจำนวนรับจริงและกดยืนยัน');
      setNotice(detail);
      sayScan(batch.requiresReview?'warn':'ok',
        batch.requiresReview?'ตรวจรายละเอียดที่สแกน':'อ่าน Data Matrix สำเร็จ',detail);
    } catch(cause) {
      const message=userMessage(cause instanceof Error?cause.message:null,'สแกนไม่สำเร็จ');
      setError(message);
      sayScan('error','สแกนไม่สำเร็จ',message);
    } finally {scanGate.current.finish();setScanBusy(false);}
  }
  async function addReviewedScan() {
    if(!scanReview || !Number.isSafeInteger(Number(scanReview.quantity)) ||
      Number(scanReview.quantity)<1 || Number(scanReview.quantity)>1000000 ||
      !scanReview.productId || !scanReview.lot.trim() || !scanReview.expiry ||
      !scanReview.locationId || !scanGate.current.beginReviewedCommit())return;
    setScanBusy(true);
    try {
      const added=await addScannedPackage(scanReview,true);
      if(added)scanGate.current.completeReview();
    }
    catch(cause){const msg=userMessage(cause instanceof Error?cause.message:null,'ตรวจ LOT ไม่สำเร็จ');setError(msg);sayScan('error','ตรวจ LOT ไม่สำเร็จ',msg);}
    finally{scanGate.current.finish();setScanBusy(false);}
  }
  async function proposeMapping() {
    if(!scanReview?.productId)return;
    const parsed=scanReview.parsed;
    const kind=parsed.gtin?'GTIN':parsed.primary?'HIBC_PRIMARY':parsed.additionalProductId?'GS1_AI240':'OTHER';
    const value=parsed.gtin??parsed.primary??parsed.additionalProductId??parsed.raw.trim();
    try {
      await proposeScanMapping(scanReview.productId,kind,value,scanReview.raw);
      setNotice('ส่งข้อเสนอการจับคู่ Barcode แล้ว · รอ Supervisor/Admin อนุมัติ');
    } catch(cause) {
      setError(userMessage(cause instanceof Error?cause.message:null,'เสนอการจับคู่ไม่สำเร็จ'));
    }
  }

  // Sequential, debounced server-side autosave. An in-flight edit can never land
  // after a newer explicit Next/Save and silently rewind a cross-device draft.
  useEffect(()=>{
    if(!draftId)return;
    const timer=setTimeout(()=>{
      const snapshot={header,lines,assessment,step};
      savedQueue.current=savedQueue.current.then(async()=>{
        const result=await saveReceivingWizardDraft(draftId,snapshot.header,snapshot.lines,snapshot.assessment,snapshot.step,true);
        if(!result.ok)setNotice('บันทึกอัตโนมัติไม่สำเร็จ · โปรดกดบันทึกร่างก่อนออกจากหน้า');
      }).catch(()=>setNotice('บันทึกอัตโนมัติไม่สำเร็จ · โปรดกดบันทึกร่างก่อนออกจากหน้า'));
    },1200);
    return ()=>clearTimeout(timer);
  },[draftId,header,lines,assessment,step]);

  function save(nextStep:number) {
    setError('');setNotice('');
    const headerIssue=wizardHeaderError(header);
    if(headerIssue){setError(headerIssue);setStep(1);return;}
    if(nextStep>=3 && (!isImported || nextStep>=4)) {
      const checklistIssue=isImported?supplierChecklistError(lines):null;
      if(checklistIssue){setError(checklistIssue);setStep(3);return;}
      const lineIssue=wizardLineError(isImported?importedLinesForFinalization(lines):lines,products,locations);
      if(lineIssue){setError(lineIssue);setStep(2);return;}
    }
    startTransition(async()=>{
      try {
        if(!draftId) {
          const result=await createReceivingWizardDraft(header);
          if(!result.ok){setError(result.message);return;}
          if (result.existingInvoice) {
            router.replace('/receive?invoice='+encodeURIComponent(result.id));
            return;
          }
          if(selectedEvidence){
            pendingEvidenceOnDraftNavigation.clear();
            pendingEvidenceOnDraftNavigation.set(result.id,{
              file:selectedEvidence,previewUrl:evidenceUrlRef.current,
            });
            // Do not revoke a blob URL now owned by the next wizard instance.
            evidenceUrlRef.current=null;
          }
          setDraftId(result.id);
          // Advance immediately: App Router can preserve this client instance
          // when only the draft search parameter changes.
          setStep(2);
          router.replace('/receive?draft='+encodeURIComponent(result.id));
          return;
        }
        await savedQueue.current;
        const result=await saveReceivingWizardDraft(draftId,header,lines,assessment,nextStep);
        if(!result.ok){setError(result.message);return;}
        setStep(nextStep);
        setNotice(nextStep===2?'บันทึกส่วนหัว Invoice เป็นร่างแล้ว':nextStep===3?'บันทึกร่างรับเข้าแล้ว':'');
      }catch(cause){setError(userMessage(cause instanceof Error?cause.message:null,'บันทึกร่างไม่สำเร็จ'));}
    });
  }

  function complete() {
    const checklistIssue=supplierChecklistError(lines);
    if(checklistIssue){setError(checklistIssue);setStep(3);return;}
    const lineIssue=wizardLineError(importedLinesForFinalization(lines),products,locations);
    if(lineIssue){setError(lineIssue);setStep(2);return;}
    const assessmentIssue=assessmentError(assessment);
    if(assessmentIssue){setError(assessmentIssue);return;}
    if(!draftId){setError('ไม่พบร่าง Invoice · กรุณาบันทึกส่วนหัวก่อน');return;}
    setError('');
    startTransition(async()=>{
      try {
        await savedQueue.current;
        if(completedInvoiceId){
          await retryEvidenceUpload();
          return;
        }
        const result=await finalizeReceivingWizard(draftId,header,lines,assessment);
        if(!result.ok){setError(result.message);return;}
        setCompletedInvoiceId(result.id);
        if(selectedEvidence){
          try {await uploadEvidenceToInvoice(result.id);}
          catch(cause) {
            setError('รับเข้าและบันทึก Stock สำเร็จแล้ว แต่แนบไฟล์ไม่สำเร็จ: '+
              userMessage(cause instanceof Error?cause.message:null,'กดแนบไฟล์อีกครั้ง'));
            return;
          }
        }
        navigateCompleted(result.id);
      }catch(cause){setError(userMessage(cause instanceof Error?cause.message:null,'ยืนยันรับเข้าไม่สำเร็จ'));}
    });
  }

  const summary=<div className="grid grid-cols-3 gap-2">
    {[{label:'น้ำยา',value:totals.products},{label:'LOT',value:totals.lots},{label:isImported&&step>=3?'รับจริงที่ตรวจแล้ว':isImported?'จำนวนตาม Bill':'จำนวนรับจริง',value:isImported&&step>=3?verifiedReceived:totals.received}].map(entry=>
      <div key={entry.label} className="min-w-0 rounded-lg bg-surface-2 p-3 text-center">
        <span className="text-xs muted block">{entry.label}</span>
        <strong className="block text-xl tabular-nums">{entry.value.toLocaleString('th-TH')}</strong>
      </div>)}
  </div>;

  return <div className="workspace-content grid gap-5 max-w-[1100px]">
    <header className="grid gap-3">
      <div><p className="eyebrow mb-1">Receiving Wizard</p><h1 className="page-title">รับน้ำยาเข้าคลัง</h1></div>
      <nav aria-label="ขั้นตอนการรับน้ำยา" className="grid grid-cols-4 gap-2">
        {TITLES.map((name,index)=><div key={name}
          className={`flex h-full min-w-0 flex-col items-center justify-center rounded-xl border p-2 text-center ${step===index+1?'border-[#087d78] bg-[#e7f4f3]':'border-line bg-surface'}`}>
          <span className="block text-xs font-semibold">ขั้นที่ {index+1}</span>
          <span className="block text-xs sm:text-sm break-words">{name}</span>
        </div>)}
      </nav>
    </header>

    {deliveryLocked&&<p className="notice text-sm">ร่างจากใบส่งของในใบสั่งซื้อ {header.poNumber} · ข้อมูลผู้ขาย เลข Invoice และวันที่ถูกผูกกับเอกสารต้นฉบับ</p>}
    {step===1 && <section className="surface p-4 sm:p-7 grid gap-4">
      <div><h2 className="font-bold text-lg">Step 1 · ส่วนหัว Invoice</h2>
        <p className="muted text-sm">กรอกข้อมูล Invoice และแนบภาพหรือเอกสารส่งของได้ (ถ้ามี) · ยังไม่เพิ่ม Stock · กดถัดไปเพื่อเก็บ Draft และรับน้ำยา</p></div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
        <label className="field min-w-0"><span>ผู้ขาย <span className="text-[#b42318]">*</span></span>
          <select className="input" disabled={deliveryLocked} value={header.vendorId} onChange={e=>setHeader({...header,vendorId:e.target.value})} aria-required="true">
            <option value="">เลือกผู้ขาย</option>{vendors.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}
          </select></label>
        <div className="grid min-w-0 gap-[7px]">
          <label className="block text-sm font-semibold" htmlFor="receive-invoice-number">
            เลขที่ Invoice <span className="text-[#b42318]">*</span>
          </label>
          <div className="flex min-w-0 items-stretch gap-2">
            <input id="receive-invoice-number" ref={invoiceNumberInput}
              className="input min-w-0 flex-1" readOnly={deliveryLocked} value={header.invoiceNumber}
              onChange={e=>{setHeader({...header,invoiceNumber:e.target.value});setInvoiceScanStatus('');}}
              autoCapitalize="characters" autoCorrect="off" spellCheck={false} autoComplete="off"
              maxLength={120} aria-required="true" placeholder="เลขที่บนเอกสาร"/>
            <button type="button" className="button secondary min-h-11 shrink-0"
              disabled={deliveryLocked} aria-expanded={invoiceScannerOpen} aria-controls="receive-invoice-scanner"
              onClick={()=>{setInvoiceScannerOpen(open=>!open);setInvoiceFeedback(null);setInvoiceScanStatus('');}}>
              <ScanLine size={18} aria-hidden/> <span>สแกน</span>
            </button>
          </div>
          {invoiceScanStatus&&<p className="muted text-xs" role="status">{invoiceScanStatus}</p>}
        </div>
        <label className="field receive-date-field min-w-0"><span>วันที่ Invoice <span className="text-[#b42318]">*</span></span>
          <span className="input receive-date-shell">
            <input className="receive-native-date" type="date"
              readOnly={deliveryLocked} value={header.invoiceDate} onChange={e=>setHeader({...header,invoiceDate:e.target.value})}
              aria-required="true"/>
          </span>
        </label>
        <label className="field min-w-0">เลขที่ PO (ถ้ามี)
          <input className="input" readOnly={deliveryLocked} value={header.poNumber} onChange={e=>setHeader({...header,poNumber:e.target.value})} maxLength={200}/></label>
      </div>
      {!deliveryLocked&&<ReceiveExcelImport vendorId={header.vendorId} products={products} supervisedWarehouses={supervisedWarehouses}/>}
      {!deliveryLocked && invoiceScannerOpen && <section id="receive-invoice-scanner" className="rounded-xl border border-line p-3 sm:p-4 grid gap-3 min-w-0"
        aria-label="สแกนเลขที่ Invoice">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0"><h3 className="font-semibold">สแกนเลขที่ Invoice</h3>
            <p className="muted text-xs">อ่าน Barcode บนเอกสารเพื่อเติมเลข Invoice เท่านั้น ยังไม่สร้าง Invoice หรือเพิ่ม Stock</p>
          </div>
          <button type="button" className="button secondary shrink-0" aria-label="ปิดการสแกน Invoice"
            onClick={()=>setInvoiceScannerOpen(false)}><X size={18} aria-hidden/></button>
        </div>
        <BarcodeScanner purpose="invoice" showManual={false} autoStart continuous
          formats={['CODE_128','CODE_39','EAN_13','QR_CODE']}
          onScan={onInvoiceScan} feedback={invoiceFeedback}/>
      </section>}
      <section className="rounded-xl border border-line p-4 grid gap-3 min-w-0" aria-label="ภาพ Invoice / เอกสารส่งของ">
        <h3 className="font-bold">ภาพ Invoice / เอกสารส่งของ</h3>
        <p className="muted text-sm">แนบภาพหรือ PDF ได้ตั้งแต่ Step 1 · ไฟล์จะอัปโหลดหลังยืนยัน Step 4 เท่านั้น</p>
        <div className="grid sm:grid-cols-2 gap-3">
          <label className="field min-w-0">ถ่ายภาพด้วยกล้อง
            <input className="input min-w-0" type="file" accept="image/*" capture="environment"
              onChange={e=>chooseEvidence(e.target.files?.[0]??null)}/></label>
          <label className="field min-w-0">เลือกจากรูปภาพ/PDF
            <input className="input min-w-0" type="file" accept="image/*,application/pdf"
              onChange={e=>chooseEvidence(e.target.files?.[0]??null)}/></label>
        </div>
        {imagePreview && <Image src={imagePreview} alt="ตัวอย่างเอกสารก่อนอัปโหลด"
          width={500} height={300} unoptimized className="max-h-64 max-w-full object-contain rounded-lg"/>}
        {selectedEvidence&&<div className="flex flex-wrap gap-2 items-center">
          <span className="text-sm break-all">{selectedEvidence.name} · {(selectedEvidence.size/1024/1024).toFixed(2)} MB · รอแนบเมื่อยืนยัน</span>
          <button type="button" className="button secondary" onClick={()=>chooseEvidence(null)}>นำไฟล์ที่เลือกออก</button>
        </div>}
        {selectedEvidence&&<p className="muted text-xs">ไฟล์นี้ยังอยู่เฉพาะในหน้าเว็บบนอุปกรณ์นี้ ไม่ได้บันทึกพร้อม Draft · หากรีเฟรชหรือออกจากหน้านี้ก่อนยืนยัน ต้องเลือกไฟล์ใหม่</p>}
      </section>
      <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
        {canAddVendor&&<Link href="/vendors/new?return=%2Freceive" className="underline">ไม่มีผู้ขายในรายการ? เพิ่มผู้ขายใหม่</Link>}
        {locationManageHref&&<Link href={locationManageHref} className="underline">จัดการตำแหน่งจัดเก็บ</Link>}
      </div>
      <div className="flex justify-end"><button className="button min-h-12" type="button" disabled={pending}
        onClick={()=>save(2)}>{pending?'กำลังบันทึกร่าง…':'ถัดไป · รับน้ำยา →'}</button></div>
    </section>}

    {step===2 && <section className="surface p-4 sm:p-7 grid gap-4">
      <div><h2 className="font-bold text-lg">Step 2 · รับเข้าน้ำยา</h2>
        <p className="muted text-sm">สแกนแล้วตรวจรายละเอียดใน Popup · ระบุเฉพาะจำนวนรับจริง · รายการล่าสุดแสดงด้านบน</p></div>
      <div className="rounded-lg bg-surface-2 p-3 text-sm"><strong>Invoice {header.invoiceNumber}</strong> · {vendorsById.get(header.vendorId)?.name??'—'}</div>
      {isImported&&<p className="notice text-sm">สร้างร่างจาก Excel แล้ว · แยก LOT ตามไฟล์ · ตรวจจำนวนและเลือก Location ที่ยังว่าง ก่อนเข้าหน้า Checklist · ไม่ต้องสแกน</p>}
      {!isImported && <div className="contents">
        <h3 className="font-bold">เพิ่มน้ำยาจาก Barcode</h3>
        <label className="field min-w-0">ตำแหน่งสำหรับการสแกนต่อเนื่อง
          <select className="input" value={sessionLocationId} onChange={e=>{
            const locationId=e.target.value;
            setSessionLocationId(locationId);
            // Apply an explicitly selected shared Location to a scan already
            // waiting for review, not only to the next decoded barcode.
            if(locationId)setScanReview(current=>current?{...current,locationId}:current);
          }}>
            <option value="">เลือกอัตโนมัติจาก Product / ครั้งก่อน</option>
            {locations.map(loc=><option key={loc.id} value={loc.id}>{loc.parent_code?loc.parent_code+' › ':''}{loc.code} · {loc.name}</option>)}
          </select>
          <span className="muted text-xs">เลือกครั้งเดียว ระบบใช้ตำแหน่งนี้กับน้ำยาที่สแกนถัดไปทุกตัว · หากเลือกจาก LOT แรก ระบบจะจำให้เอง · เปลี่ยนเฉพาะ LOT ได้โดยไม่เปลี่ยนตำแหน่งหลัก</span>
        </label>
        <BarcodeScanner onScan={onScan} dock continuous feedback={scanFeedback}
          summary={<span className="text-sm font-semibold">ร่าง {totals.lots} LOT · {totals.received.toLocaleString('th-TH')} หน่วย</span>}/>
        {locationPath && <Link className="button secondary justify-self-start" href={locationPath}>เปิดตำแหน่งที่สแกน</Link>}
        {scanReview && <div className="fixed inset-0 z-[100] flex items-center justify-center overflow-y-auto bg-slate-950/65 px-3 py-4 sm:px-6 sm:py-8">
          <section role="dialog" aria-modal="true" aria-labelledby="receiving-scan-dialog-title"
            className="w-full max-w-xl max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-2xl bg-white p-4 shadow-2xl sm:p-6 grid gap-4 text-slate-900">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 id="receiving-scan-dialog-title" className="font-bold text-lg">ตรวจสอบน้ำยาที่สแกน</h3>
                <p className="text-sm text-slate-600">กรอกจำนวนรับจริงแล้วกดยืนยัน (หรือ Enter) · Popup จะปิดและกล้องพร้อมสแกนรายการถัดไปทันที</p>
              </div>
              <button className="button secondary shrink-0" type="button" disabled={scanBusy}
                aria-label="ปิด Popup ผลสแกน" onClick={()=>{scanGate.current.completeReview();setScanReview(null);setError('');}}>
                <X size={18} aria-hidden/>
              </button>
            </div>
            <div className="rounded-xl bg-slate-100 p-3 grid gap-1 text-sm">
              <strong>{productsById.get(scanReview.productId)?.product_code??'ยังไม่พบ Product ที่จับคู่'}</strong>
              <span>{productsById.get(scanReview.productId)?.display_name??'เลือก Product จากทะเบียนด้านล่าง'}</span>
              <span className="break-all text-xs text-slate-600">REF (240): {scanReview.parsed.additionalProductId??'—'} · GTIN (01): {scanReview.parsed.gtin??'—'}</span>
              <span className="break-all text-xs text-slate-500">Barcode: {scanReview.raw}</span>
            </div>
            {scanReview.parsed.warnings.map((warning,n)=><p className="text-sm text-amber-800" role="alert" key={n}>⚠ {warning}</p>)}
            <InvoiceReagentPicker products={products} value={scanReview.productId}
              onChange={productId=>setScanReview(previous=>previous?{...previous,productId,locationId:suggestedLocation(productId)}:previous)}/>
            <div className="grid sm:grid-cols-2 gap-3 min-w-0">
              <label className="field min-w-0">LOT <span className="text-red-700">*</span>
                <input className="input" autoCapitalize="characters" value={scanReview.lot}
                  onChange={e=>setScanReview(previous=>previous?{...previous,lot:e.target.value}:previous)}/></label>
              <label className="field receive-date-field min-w-0">วันหมดอายุ <span className="text-red-700">*</span>
                <span className="input receive-date-shell">
                  <input type="date" className="receive-native-date" value={scanReview.expiry}
                    onChange={e=>setScanReview(previous=>previous?{...previous,expiry:e.target.value}:previous)}/>
                </span>
              </label>
              <label className="field min-w-0">ตำแหน่งจัดเก็บ <span className="text-red-700">*</span>
                <select className="input" value={scanReview.locationId}
                  onChange={e=>setScanReview(previous=>previous?{...previous,locationId:e.target.value}:previous)}>
                  <option value="">เลือกตำแหน่ง</option>
                  {locations.map(loc=><option key={loc.id} value={loc.id}>{loc.parent_code?loc.parent_code+' › ':''}{loc.code} · {loc.name}</option>)}
                </select>
              </label>
              <label className="field min-w-0"><span>จำนวนรับจริง <span className="text-red-700">*</span></span>
                <IntegerQuantityInput ref={scanQuantityRef} className="input min-h-12 text-lg font-semibold"
                  min="1" max="1000000" enterKeyHint="done" placeholder="กรอกจำนวนที่รับจริง" value={scanReview.quantity}
                  onChange={e=>setScanReview(previous=>previous?{...previous,quantity:e.target.value}:previous)}
                  onKeyDown={event=>{
                    if(event.key==='Enter'){
                      event.preventDefault();
                      void addReviewedScan();
                    }
                  }}/>
              </label>
            </div>
            {error && <p role="alert" className="error text-sm">{error}</p>}
            <div className="flex flex-wrap gap-2 justify-end">
              <button type="button" className="button secondary" disabled={scanBusy}
                onClick={()=>void proposeMapping()}>เสนอจับคู่ Barcode</button>
              <button type="button" className="button min-h-12"
                disabled={scanBusy||pending||!scanReview.productId||!scanReview.lot.trim()||!scanReview.expiry||
                  !scanReview.locationId||!Number.isSafeInteger(Number(scanReview.quantity))||
                  Number(scanReview.quantity)<1||Number(scanReview.quantity)>1000000}
                onClick={()=>void addReviewedScan()}>{scanBusy?'กำลังตรวจสอบ…':'ยืนยันและสแกนต่อ'}</button>
            </div>
          </section>
        </div>}
        <h3 className="font-bold">หรือเพิ่มน้ำยาด้วยตนเอง</h3>
        <InvoiceReagentPicker products={products} value="" onChange={addProduct}/>
      </div>}
      {lines.map((line,index)=>{
        const product=productsById.get(line.productId);
        const amount=line.packages.reduce((total,p)=>total+(Number(p.quantity)||0),0);
        return <article key={line.id} className="rounded-xl border border-line p-3 sm:p-4 grid gap-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0"><strong>{index+1}. {product?.product_code??'น้ำยา'}</strong>
              <p className="muted text-sm break-words">{product?.display_name??'—'}</p></div>
            {!isImported&&<button className="button secondary text-[#a83442] shrink-0" disabled={pending} type="button"
              onClick={()=>setWizardLines(old=>old.filter(item=>item.id!==line.id))}>ลบ</button>}
          </div>
          <div className="grid gap-3">
            {line.packages.map((pkg,lotIndex)=><div key={pkg.id} className="rounded-lg bg-surface-2 p-3 grid gap-3">
              <div className="flex items-center justify-between gap-2">
                <strong className="text-sm">LOT {lotIndex+1}</strong>
                {!isImported&&<button type="button" className="button secondary" disabled={line.packages.length<=1 || pending}
                  onClick={()=>alterLine(line.id,old=>({...old,packages:old.packages.filter(p=>p.id!==pkg.id)}))}>ลบ LOT</button>}
              </div>
              <div className="grid sm:grid-cols-2 gap-3">
                <label className="field min-w-0"><span>LOT <span className="text-[#b42318]">*</span></span>
                  <input className="input" autoCapitalize="characters" autoComplete="off" value={pkg.lot}
                    onChange={e=>alterLot(line.id,pkg.id,{lot:e.target.value})}/></label>
                <label className="field receive-date-field min-w-0"><span>วันหมดอายุ <span className="text-[#b42318]">*</span></span>
                  <span className="input receive-date-shell">
                    <input className="receive-native-date" type="date" value={pkg.expiry}
                      onChange={e=>alterLot(line.id,pkg.id,{expiry:e.target.value})}/>
                  </span>
                </label>
                <label className="field min-w-0"><span>ตำแหน่งจัดเก็บ <span className="text-[#b42318]">*</span></span>
                  <select className="input" value={pkg.locationId}
                    onChange={e=>alterLot(line.id,pkg.id,{locationId:e.target.value})}>
                    <option value="">เลือกตำแหน่ง</option>{locations.map(loc=><option key={loc.id} value={loc.id}>
                      {loc.parent_code?loc.parent_code+' › ':''}{loc.code} · {loc.name}
                    </option>)}</select></label>
                <div className="grid gap-1 min-w-0">
                  <label className="field" htmlFor={'receive-qty-'+pkg.id}>จำนวนรับจริง *</label>
                  <div className="flex gap-2 items-stretch min-w-0">
                    <IntegerQuantityInput id={'receive-qty-'+pkg.id} className="input min-w-0 flex-1" min="1"
                      value={pkg.quantity} onChange={e=>alterLot(line.id,pkg.id,{quantity:e.target.value})}/>
                  </div>
                </div>
              </div>
            </div>)}
          </div>
          {!isImported&&<button className="button secondary justify-self-start" type="button" disabled={pending}
            onClick={()=>alterLine(line.id,old=>({...old,packages:[makeLot(nextLotLocation(old)),...old.packages]}))}>+ เพิ่ม LOT</button>}
          <p className="muted text-sm font-medium">รับจริงรวม {amount.toLocaleString('th-TH')} หน่วย · {line.packages.length} LOT</p>
        </article>;
      })}
      {!lines.length && <p className="rounded-xl border border-dashed border-line p-4 muted text-sm">ยังไม่มีรายการ · สแกนหรือค้นหาน้ำยาเพื่อเริ่มรับเข้า</p>}
      {summary}
      <div className="flex flex-wrap gap-2 justify-between">
        <button className="button secondary" type="button" disabled={pending} onClick={()=>setStep(1)}>← ย้อนกลับ</button>
        <div className="flex flex-wrap gap-2">
          <button className="button secondary" type="button" disabled={pending} onClick={()=>save(2)}>บันทึกร่าง</button>
          <button className="button" type="button" disabled={pending} onClick={()=>save(3)}>ถัดไป · ตรวจสอบ →</button>
        </div>
      </div>
    </section>}

    {step===3 && <section className="surface p-4 sm:p-7 grid gap-4">
      <div><h2 className="font-bold text-lg">Step 3 · ตรวจสอบก่อนยืนยัน</h2>
        <p className="muted text-sm">{isImported?'แตะ รับแล้ว หรือ ไม่ได้รับ แยกทีละ LOT · ข้อมูลจะบันทึกใน Draft โดยยังไม่เพิ่ม Stock':'ตรวจทุกรายการให้ถูกต้อง ก่อนทำการประเมิน · ยังไม่เพิ่ม Stock'}</p></div>
      <div className="rounded-xl bg-surface-2 p-4 text-sm grid gap-1">
        <strong>Invoice {header.invoiceNumber}</strong>
        <span>ผู้ขาย: {vendorsById.get(header.vendorId)?.name??'—'}</span>
        <span>วันที่: {header.invoiceDate} · PO: {header.poNumber||'—'}</span>
      </div>
      {isImported&&<p className="rounded-lg bg-surface-2 p-3 text-sm font-semibold">ตรวจแล้ว {checkedLots}/{totals.lots} LOT · รับจริง {verifiedReceived.toLocaleString('th-TH')} หน่วย</p>}
      {lines.map(line=><div key={line.id} className="rounded-xl border border-line p-3 grid gap-2">
        <strong>{productsById.get(line.productId)?.product_code} · {productsById.get(line.productId)?.display_name}</strong>
        <p className="muted text-sm">รับจริง {line.packages.reduce((n,p)=>n+Number(p.quantity),0)} หน่วย · {line.packages.length} LOT</p>
        {line.packages.map(pkg=><div key={pkg.id} className="rounded-lg bg-surface-2 p-3 text-sm grid gap-2">
          <div><strong>LOT {pkg.lot}</strong> · {line.source==='supplier_excel'?'ตาม Bill '+pkg.expectedQuantity+' / รับจริง '+pkg.quantity:pkg.quantity} หน่วย
            <p className="muted">หมดอายุ {pkg.expiry} · {locationsById.get(pkg.locationId)?.name??'ยังไม่ระบุตำแหน่ง'}</p></div>
          {line.source==='supplier_excel'&&<div className="flex flex-wrap gap-2">
            <button type="button" disabled={pending||!pkg.locationId||!Number.isSafeInteger(Number(pkg.quantity))||Number(pkg.quantity)<1}
              className={pkg.verified?'button':'button secondary'} aria-pressed={Boolean(pkg.verified)}
              onClick={()=>alterLot(line.id,pkg.id,{verified:!pkg.verified,notReceived:false})}>
              {pkg.verified?'✓ รับแล้ว':'รับแล้ว ✓'}
            </button>
            <button type="button" disabled={pending} aria-pressed={Boolean(pkg.notReceived)}
              className={pkg.notReceived?'button':'button secondary'}
              onClick={()=>alterLot(line.id,pkg.id,{notReceived:!pkg.notReceived,verified:false})}>
              {pkg.notReceived?'✓ ไม่ได้รับ':'ไม่ได้รับ'}
            </button>
            {!pkg.locationId&&!pkg.notReceived&&<span className="text-xs text-amber-800 self-center">กรุณาเลือก Location ใน Step 2 ก่อนติ๊กรับ</span>}
          </div>}
        </div>)}
      </div>)}
      {summary}
      {selectedEvidence&&<p className="notice text-sm">เอกสารรอแนบ: {selectedEvidence.name} · จะอัปโหลดหลังยืนยันใน Step 4</p>}
      <div className="flex flex-wrap gap-2 justify-between">
        <button className="button secondary" disabled={pending} type="button" onClick={()=>setStep(2)}>← แก้รายการรับเข้า</button>
        <button className="button" disabled={pending} type="button" onClick={()=>save(4)}>ถัดไป · ประเมิน →</button>
      </div>
    </section>}

    {step===4 && <section className="surface p-4 sm:p-7 grid gap-4">
      <div><h2 className="font-bold text-lg">Step 4 · ประเมินการรับเข้า</h2>
        <p className="muted text-sm">เมื่อยืนยัน ระบบสร้าง Invoice และบันทึก Stock กับผลประเมินเป็นธุรกรรมเดียว</p></div>
      {summary}
      {selectedEvidence&&<p className="muted text-sm">เอกสารรอแนบ: {selectedEvidence.name}</p>}
      {isImported&&importShortage&&<p className="notice text-sm">มีรายการรับไม่ครบตาม Excel · Invoice จะคงยอดค้างรับ โปรดเลือก “พบปัญหา” ในความถูกต้องของรายการและระบุหมายเหตุในแบบประเมิน</p>}
      <ReceiptAssessmentFields value={assessment} onChange={setAssessment}/>
      <button className="button secondary justify-self-start" type="button" disabled={pending} onClick={()=>save(4)}>บันทึกแบบประเมินเป็นร่าง</button>
      {completedInvoiceId && <div className="notice grid gap-3" role="status">
        <strong>ยืนยันรับน้ำยาและบันทึก Stock เรียบร้อยแล้ว</strong>
        <p className="text-sm">ขั้นตอนนี้ไม่สามารถยืนยันซ้ำได้ · หากไฟล์แนบไม่สำเร็จ กดแนบไฟล์อีกครั้ง หรือเปิด Invoice เพื่อตรวจสอบ</p>
        <div className="flex flex-wrap gap-2">
          <button className="button" type="button" disabled={evidenceBusy} onClick={()=>void retryEvidenceUpload()}>{evidenceBusy?'กำลังแนบ…':'แนบไฟล์อีกครั้ง'}</button>
          <button className="button secondary" type="button" onClick={()=>navigateCompleted(completedInvoiceId)}>เปิด Invoice ที่รับแล้ว</button>
        </div>
      </div>}
      {!completedInvoiceId&&<div className="flex flex-wrap gap-2 justify-between">
        <button className="button secondary" type="button" disabled={pending} onClick={()=>setStep(3)}>← กลับไปตรวจสอบ</button>
        <button className="button min-h-12" type="button" disabled={pending || !!assessmentError(assessment)}
          onClick={complete}>{pending?'กำลังบันทึก…':'ยืนยันรับเข้าและจบกระบวนการ'}</button>
      </div>}
    </section>}

    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p className="notice text-sm" role="status">{notice}</p>}

    {step===1 && <section className="surface p-4 sm:p-7 grid gap-3">
      <div><h2 className="font-bold text-lg">Invoice ล่าสุด</h2><p className="muted text-sm">เลือก Invoice เดิมเพื่อดูประวัติหรือรับส่วนที่ค้าง</p></div>
      {recentInvoices.map(item=><Link className="flex flex-wrap justify-between items-center gap-2 p-3 rounded-lg border border-line no-underline text-[var(--ink)]"
        key={item.id} href={'/receive?invoice='+item.id}>
        <span><strong className="block">{item.invoice_number}</strong>
          <span className="text-xs muted">{item.invoice_date} · {vendorsById.get(item.vendor_id)?.name??'ผู้ขาย'}</span></span>
        <span className="badge">{({open:'ค้างรับ',closed:'รับครบ',closed_short:'ปิดรับไม่ครบ',cancelled:'ยกเลิก'} as Record<string,string>)[item.status]??item.status}</span>
      </Link>)}
      {!recentInvoices.length&&<p className="muted text-sm">ยังไม่มี Invoice</p>}
      <h3 className="font-bold border-t border-line pt-3">ร่างที่ยังทำไม่เสร็จ</h3>
      {recentDrafts.filter(item=>item.id!==draftId).map(item=><Link className="flex justify-between items-center gap-2 p-3 rounded-lg border border-line no-underline text-[var(--ink)]"
        key={item.id} href={'/receive?draft='+item.id}>
        <span><strong>{item.invoice_number}</strong><span className="block text-xs muted">{vendorsById.get(item.vendor_id)?.name??'ผู้ขาย'} · บันทึกร่าง</span></span>
        <span className="text-sm underline">ทำรายการต่อ →</span>
      </Link>)}
      {!recentDrafts.length&&<p className="muted text-sm">ไม่มีร่างค้าง</p>}
    </section>}
  </div>;
}
