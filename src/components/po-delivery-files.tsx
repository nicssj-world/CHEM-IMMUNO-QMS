'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Download, FileSpreadsheet, Upload } from 'lucide-react';
import { DELIVERY_LIMIT, type DeliveryFiles } from '@/lib/po-delivery';
import { formatThaiDateTime } from '@/lib/format';
import { deliveryReceiptLabel } from '@/lib/po-delivery';
import { DeliveryReceiptAction } from './po-delivery-queue';

export function PoDeliveryFiles({orderId, delivery}:{orderId:string;delivery:DeliveryFiles}) {
  const router=useRouter();
  const input=useRef<HTMLInputElement>(null);
  const [file,setFile]=useState<File|null>(null);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const endpoint='/api/purchase-orders/'+orderId+'/delivery';
  async function upload() {
    if (!file || pending || !delivery.canUpload) return;
    setError('');setNotice('');
    if (!/\.(xlsx|xls)$/i.test(file.name) || file.size===0 || file.size>DELIVERY_LIMIT) {
      setError('เลือกไฟล์ Excel (.xlsx หรือ .xls) ขนาดไม่เกิน 4 MB');return;
    }
    setPending(true);
    try {
      const form=new FormData();form.append('file',file);
      const response=await fetch(endpoint,{method:'POST',body:form});
      if (!response.ok) {
        const data=await response.json().catch(()=>null);
        setError(data?.message??'อัปโหลดไม่สำเร็จ กรุณาลองใหม่');return;
      }
      setFile(null);if(input.current)input.current.value='';
      setNotice('แนบใบส่งของสำเร็จ');router.refresh();
    } catch {setError('เชื่อมต่อไม่สำเร็จ กรุณาลองใหม่');}
    finally {setPending(false);}
  }
  if (!delivery.canRead && !delivery.error) return null;
  return <section className="surface print-hide p-4 sm:p-5 grid gap-3 min-w-0" aria-label="ใบส่งของ">
    <h3 className="font-semibold flex items-center gap-2"><FileSpreadsheet size={18} aria-hidden /> ใบส่งของ (Excel)</h3>
    {delivery.error && <p className="error" role="alert">โหลดใบส่งของไม่สำเร็จ · กรุณาโหลดหน้าใหม่</p>}
    {!delivery.error && !delivery.files.length && <p className="muted text-sm">ยังไม่มีไฟล์ใบส่งของ</p>}
    {!delivery.error&&!delivery.canUpload&&<p className="muted text-xs">แนบไฟล์ได้โดยผู้แทนที่ยืนยันใบสั่งซื้อ หรือ Admin ที่ดูแลครบทุกคลังของใบสั่งซื้อ (หลังยืนยันและก่อนยกเลิก)</p>}
    {delivery.receiptError&&<p className="error text-sm" role="alert">อ่านสถานะรับเข้าไม่สำเร็จ</p>}
    {delivery.files.map(item=>{const receipt=delivery.receipts?.find(r=>r.key===item.key);return <div key={item.key} className="border border-line rounded-lg p-3 flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 flex-1 basis-48">
        <p className="text-sm break-all">{item.filename}</p>
        <p className="muted text-xs">{receipt?.uploaderName?'ผู้แนบ: '+receipt.uploaderName+' · ':''}{formatThaiDateTime(item.uploadedAt)}{item.size!==null?' · '+Math.max(1,Math.round(item.size/1024))+' KB':''}</p>
              {receipt&&<p className="text-sm">{deliveryReceiptLabel(receipt)}</p>}
      </div>
      <a className="button secondary min-h-11 shrink-0" href={endpoint+'?file='+encodeURIComponent(item.key)}><Download size={16} aria-hidden /> ดาวน์โหลด</a>
      {receipt&&<DeliveryReceiptAction item={{...receipt,filename:item.filename}}/>}
    </div>})}
    {delivery.canUpload && <div className="grid gap-2">
      <p className="muted text-xs">ใช้ไฟล์ .xlsx รูปแบบ Bill สำหรับรับเข้าโดยตรง · ไฟล์ .xls ใช้ดาวน์โหลดได้เท่านั้น</p>
      <label className="field">แนบไฟล์ใบส่งของ (.xlsx หรือ .xls ไม่เกิน 4 MB ต่อไฟล์)
        <input ref={input} type="file" className="input min-w-0" accept=".xlsx,.xls" disabled={pending}
          onChange={e=>{setFile(e.target.files?.[0]??null);setError('');setNotice('');}} />
      </label>
      <button type="button" className="button min-h-11 justify-self-start" disabled={!file||pending} aria-busy={pending} onClick={()=>void upload()}>
        <Upload size={16} aria-hidden /> {pending?'กำลังอัปโหลด…':'แนบใบส่งของ'}
      </button>
    </div>}
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p className="notice" role="status">{notice}</p>}
  </section>;
}
