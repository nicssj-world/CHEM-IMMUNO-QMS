'use client';
import { useState } from 'react';
import Link from 'next/link';
import { FileSpreadsheet } from 'lucide-react';
import { deliveryReceiveHref,deliveryReceiptLabel,type DeliveryQueueItem } from '@/lib/po-delivery';
import { formatThaiDateTime } from '@/lib/format';
import { ReceiveExcelImport } from './receive-excel-import';
import type { SupplierProductMatch } from '@/lib/supplier-bill-import';

export function DeliveryReceiptAction({item}:{item:DeliveryQueueItem}) {
  if(item.invoiceId && item.canReceive) return <Link className="button secondary min-h-11" href={'/receive?invoice='+item.invoiceId}>ดู Invoice</Link>;
  if(item.draftId && item.canReceive) return <Link className="button min-h-11" href={'/receive?draft='+item.draftId}>รับเข้าต่อ</Link>;
  if(item.status==='draft') return <span className="muted text-sm">{item.draftOwner?'กำลังรับเข้าโดย '+item.draftOwner:'มีร่างรับเข้าแล้ว'}</span>;
  if(item.canReceive && item.status==='pending') return item.filename.toLowerCase().endsWith('.xlsx')
    ? <Link className="button min-h-11" href={deliveryReceiveHref(item.orderId,item.key)}>นำไปรับเข้า</Link>
    : <span className="muted text-sm">ต้องใช้ไฟล์ .xlsx สำหรับรับเข้า</span>;
  return null;
}

export function PoDeliveryQueue({items,error}:{items:DeliveryQueueItem[];error:boolean}) {
  const [filter,setFilter]=useState<'pending'|'draft'|'received'>('pending');
  const groups=[['pending','รอรับเข้า'],['draft','กำลังรับเข้า'],['received','รับเข้าแล้ว']] as const;
  return <section className="surface p-4 sm:p-5 grid gap-3" aria-label="ใบส่งของจากผู้แทนขาย">
    <h2 className="font-semibold flex gap-2 items-center"><FileSpreadsheet size={20} aria-hidden /> ใบส่งของจากผู้แทนขาย</h2>
    {error?<p className="error" role="alert">อ่านคิวใบส่งของไม่สำเร็จ · กรุณาโหลดหน้าใหม่</p>:<>
      <div className="grid grid-cols-3 gap-2" role="group" aria-label="สถานะใบส่งของ">{groups.map(([key,label])=><button key={key} type="button" aria-pressed={filter===key} className={'button min-h-11 text-xs sm:text-sm '+(filter===key?'':'secondary')} onClick={()=>setFilter(key)}>{label} ({items.filter(i=>i.status===key).length})</button>)}</div>
      <div className="grid gap-2 max-h-[24rem] overflow-y-auto">{items.filter(i=>i.status===filter).map(item=><div key={item.orderId+'/'+item.key} className="border border-line rounded-lg p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-48"><p className="font-medium break-all">{item.filename}</p>
          <p className="text-sm"><Link className="underline" href={'/purchase-orders/'+item.orderId}>{item.poNumber}</Link> · {deliveryReceiptLabel(item)}</p>
          <p className="muted text-xs">{item.uploaderName}{item.uploadedAt?' · '+formatThaiDateTime(item.uploadedAt):''}</p>
        </div><DeliveryReceiptAction item={item}/>
      </div>)}
      {!items.some(i=>i.status===filter)&&<p className="muted text-sm">ไม่มีรายการ</p>}</div>
    </>}
  </section>;
}

export function PoDeliveryImport({item,vendors,products,supervisedWarehouses}:{item:DeliveryQueueItem;vendors:{id:string;name:string}[];products:SupplierProductMatch[];supervisedWarehouses:{id:number;code:string}[]}) {
  const [vendorId,setVendorId]=useState(item.vendorId??'');
  return <main className="grid gap-4">
    <div><Link href="/receive" className="muted text-sm">← กลับหน้ารับเข้า</Link><h1 className="page-title mt-2">รับเข้าจากใบส่งของ</h1>
      <p className="muted text-sm">{item.poNumber} · {item.filename}</p></div>
    <section className="surface p-4 sm:p-5 grid gap-3">
      <p className="text-sm">เลือกผู้ขายให้ตรงกับ Invoice ก่อนนำเข้า ระบบจะใช้ไฟล์ต้นฉบับจากใบสั่งซื้อ</p>
      <label className="field">ผู้ขาย <span className="text-red-600">*</span><select className="input" value={vendorId} onChange={e=>setVendorId(e.target.value)}><option value="">— เลือกผู้ขาย —</option>{vendors.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
      {vendorId&&<ReceiveExcelImport key={vendorId} vendorId={vendorId} products={products} supervisedWarehouses={supervisedWarehouses} source={{orderId:item.orderId,key:item.key,filename:item.filename}}/>}
    </section>
  </main>;
}
