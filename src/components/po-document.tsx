'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CircleCheck, FileSpreadsheet, Pencil, Printer, XCircle } from 'lucide-react';
import { ConfirmDialog } from './confirm-dialog';
import { PoDeliveryFiles } from './po-delivery-files';
import type { DeliveryFiles, ReceivedQuantity } from '@/lib/po-delivery';
import { cancelPurchaseOrder, confirmPurchaseOrderAsSeller, type SellerConfirmation } from '@/app/actions/purchase-orders';
import type { OrderDocumentHeader, OrderLine } from '@/lib/purchase-order-data';
import { poStatusLabels, printableLines, purchaseOrderFilename, ropText } from '@/lib/purchase-orders';
import { formatDateBE, formatThaiDateTime } from '@/lib/format';
import { unitLabel } from '@/lib/units';

const fmt = (n: number | string | null) => n === null ? '—' : Number(n).toLocaleString('th-TH', { maximumFractionDigits: 3 });

/** The saved order (snapshot only). Screen shows every line; the printout leaves out zero-quantity lines. */
export function PoDocument({ header, lines, created, canCancel, canSellerConfirm, canEdit, revised = false, delivery = null, received = null }: { header: OrderDocumentHeader; lines: OrderLine[]; created: boolean; canCancel: boolean; canSellerConfirm: boolean; canEdit: boolean; revised?: boolean; delivery?: DeliveryFiles | null; received?:{data:ReceivedQuantity[];error:boolean}|null }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [savedConfirmation, setSavedConfirmation] = useState<SellerConfirmation | null>(null);
  const confirmedAt = savedConfirmation?.acknowledged_at ?? header.acknowledged_at;
  const confirmedName = savedConfirmation?.acknowledged_by_name ?? header.acknowledged_by_name;
  const sellerSignature = savedConfirmation ? savedConfirmation.acknowledged_signature_png_snapshot : header.acknowledged_signature_png_snapshot;
  async function confirmAsSeller() {
    if (!canSellerConfirm || confirming || pending || confirmedAt) return;
    setConfirming(true); setConfirmError('');
    try {
      const result = await confirmPurchaseOrderAsSeller(header.id, header.order_revision);
      if (!result.ok) { setConfirmError(result.message); return; }
      setSavedConfirmation(result.confirmation); router.refresh();
    } catch { setConfirmError('เชื่อมต่อไม่สำเร็จ กรุณาลองใหม่'); }
    finally { setConfirming(false); }
  }
  const printed = printableLines(lines);
  const zero = lines.length - printed.length;
  const numberOf = new Map(printed.map((line, index) => [line.id, index + 1]));
  const signerName = header.signer_name_snapshot ?? header.created_by_name;

  async function exportExcel() {
    if (exporting || !header.po_number) return;
    setExporting(true);
    setExportError('');
    try {
      const response = await fetch(`/api/purchase-orders/${header.id}/excel`);
      if (!response.ok || !response.headers.get('content-type')?.startsWith('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')) {
        setExportError('ดาวน์โหลดไฟล์ Excel ไม่สำเร็จ กรุณาโหลดหน้าใหม่แล้วลองอีกครั้ง');
        return;
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = purchaseOrderFilename(header.po_number);
      document.body.append(link);
      link.click();
      link.remove();
      // Safari can begin reading the blob after the click handler completes.
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch {
      setExportError('เชื่อมต่อไม่สำเร็จ กรุณาลองดาวน์โหลดไฟล์ Excel อีกครั้ง');
    } finally {
      setExporting(false);
    }
  }
  async function cancel() {
    if (pending || confirming) return;
    setPending(true); setError('');
    try {
      const result = await cancelPurchaseOrder(header.id);
      if (!result.ok) { setError(result.message); return; }
      setOpen(false); router.refresh();
    } catch { setError('เชื่อมต่อไม่สำเร็จ กรุณาลองใหม่'); }
    finally { setPending(false); }
  }
  return <main className="po-detail grid min-w-0 gap-4">
    {revised && <p className="notice print-hide" role="status">บันทึกการแก้ไขใบสั่งซื้อสำเร็จ</p>}
    {created && <p className="notice print-hide flex items-center gap-2" role="status"><CircleCheck size={18} aria-hidden /> สร้างใบสั่งซื้อสำเร็จ · เลขที่ {header.po_number}</p>}
    <div className="print-hide flex flex-wrap items-center gap-2">
      <button type="button" className="button min-h-12" disabled={confirming} onClick={() => window.print()}><Printer size={18} aria-hidden /> พิมพ์ / บันทึก PDF</button>
      {header.po_number && <button type="button" className="button min-h-12 !bg-emerald-700 hover:!bg-emerald-800" disabled={exporting} aria-busy={exporting} onClick={() => void exportExcel()}>
        <FileSpreadsheet size={18} aria-hidden /> {exporting ? 'กำลังเตรียมไฟล์…' : 'Export Excel'}
      </button>}
      {canSellerConfirm && !confirmedAt && header.status === 'ordered' && <><button type="button" className="button min-h-12 !bg-emerald-700 !text-white" disabled={confirming || pending} aria-busy={confirming} aria-describedby="po-seller-signature-notice" onClick={() => void confirmAsSeller()}><CircleCheck size={18} aria-hidden /> {confirming ? 'กำลังยืนยัน…' : 'ยืนยันใบสั่งซื้อ'}</button><p id="po-seller-signature-notice" className="muted text-sm basis-full">เมื่อยืนยัน ระบบจะใช้ลายเซ็นที่บันทึกไว้ในบัญชีของคุณ (ถ้ามี)</p></>}
      {canEdit && !confirmedAt && <Link className="button secondary min-h-12" href={`/purchase-orders/${header.id}?edit=1`}><Pencil size={17} aria-hidden /> แก้ไขใบสั่งซื้อ</Link>}
      {canCancel && <button type="button" disabled={confirming || pending} className="button secondary min-h-12 text-[#a83442]" onClick={() => { setError(''); setOpen(true); }}><XCircle size={17} aria-hidden /> ยกเลิกใบสั่งซื้อ</button>}
      {zero > 0 && <p className="muted text-sm">รายการที่ยอดสั่งซื้อเป็น 0 ({zero} รายการ) แสดงบนหน้าจอเท่านั้น</p>}
    </div>

    {confirmError && <p className="error print-hide" role="alert">{confirmError}</p>}
    {exportError && <p className="error print-hide" role="alert">{exportError}</p>}
    {(header.status === 'ordered' || confirmedAt) && <section className="surface print-hide p-4 grid gap-1" aria-live="polite">
      <div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold">{confirmedAt ? 'ผู้แทนขายยืนยันแล้ว' : 'การยืนยันของผู้แทนขาย'}</h3><span className={'badge ' + (confirmedAt ? '!bg-emerald-50 !text-emerald-800' : '!bg-amber-50 !text-amber-800')}>{confirmedAt ? 'ยืนยันแล้ว' : 'รอยืนยัน'}</span></div>
      {confirmedAt && <p className="text-sm"><span>ผู้ยืนยัน: {confirmedName}</span><span className="block muted">{formatThaiDateTime(confirmedAt)}</span></p>}
    </section>}
    {confirmedAt && delivery && <PoDeliveryFiles orderId={header.id} delivery={delivery} uploaderName={confirmedName} />}
    {received&&<PoReceivingProgress lines={lines} received={received}/>}
    <article className="po-document surface min-w-0 p-5 sm:p-8 grid gap-5">
      <header className="grid sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 items-start border-b border-line pb-4">
        <div className="flex gap-3 items-start">
          {/* eslint-disable-next-line @next/next/no-img-element -- static branding image, also used by the approved PDF header */}
          <img src="/images/cbh-lab-logo-v3.png" alt="" width={52} height={52} className="shrink-0" />
          <div>
            <p className="font-bold">กลุ่มงานเทคนิคการแพทย์ โรงพยาบาลชลบุรี</p>
            <p>งานเคมีคลินิกและภูมิคุ้มกันวิทยา</p>
            <h2 className="text-xl font-bold mt-2">ใบสั่งซื้อน้ำยา</h2>
          </div>
        </div>
        <dl className="text-sm grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 po-meta">
          <dt className="muted">เลขที่ใบสั่งซื้อ:</dt><dd className="font-semibold tabular-nums">{header.po_number}</dd>
          <dt className="muted">วันที่สั่งซื้อ:</dt><dd>{formatDateBE(header.confirmed_at)}</dd>
          {header.order_revision > 0 && <><dt className="muted">แก้ไขล่าสุด:</dt><dd>{formatThaiDateTime(header.updated_at)}</dd></>}
          <dt className="muted">ผู้สั่งซื้อ:</dt><dd>{signerName}</dd>
          {header.template_name_snapshot && <><dt className="muted">Template:</dt><dd>{header.template_name_snapshot}</dd></>}
          <dt className="muted">สถานะ:</dt><dd className={header.status === 'cancelled' ? 'text-[#a83442] font-semibold' : ''}>{poStatusLabels[header.status] ?? header.status}</dd>
        </dl>
      </header>
      <p className="text-xs muted">ยอดเบิก 30 วัน: {formatThaiDateTime(header.usage_period_start)} ถึง {formatThaiDateTime(header.usage_period_end)} · ตัวเลขทั้งหมดเป็นข้อมูล ณ เวลายืนยันสั่งซื้อ</p>

      <div className="po-print-table-wrap table-wrap">
        <table className="data-table po-print-table">
          <colgroup><col className="po-col-no" /><col /><col className="po-col-num" /><col className="po-col-num" /><col className="po-col-num" /><col className="po-col-order" /></colgroup>
          <thead><tr>
            <th scope="col" className="text-center">ลำดับ</th><th scope="col">รายการน้ำยา</th><th scope="col" className="text-right">ยอดเบิก 30 วัน</th>
            <th scope="col" className="text-right">ยอดคงเหลือ</th><th scope="col" className="text-right">จำนวนขั้นต่ำ (ROP)</th><th scope="col" className="text-right po-order-cell">ยอดสั่งซื้อ</th>
          </tr></thead>
          <tbody>{lines.map(line => {
            const zeroLine = !numberOf.has(line.id);
            return <tr key={line.id} className={zeroLine ? 'print-hide text-slate-500' : ''}>
              <td className="text-center tabular-nums">{numberOf.get(line.id) ?? '—'}</td>
              <td className="po-name"><span className="tabular-nums">{line.product_code_snapshot}</span> · {line.product_name_snapshot}
                {line.packing_snapshot && <span className="block whitespace-pre-line text-xs muted">ขนาดบรรจุ {line.packing_snapshot}</span>}</td>
              <td className="text-right tabular-nums">{fmt(line.issued_30d_snapshot)}</td>
              <td className="text-right tabular-nums">{fmt(line.stock_balance_snapshot)}</td>
              <td className="text-right tabular-nums">{line.rop_snapshot === null ? ropText(null) : fmt(line.rop_snapshot)}</td>
              <td className="text-right tabular-nums po-order-cell"><strong>{fmt(line.order_quantity)}</strong> <span className="text-xs">{unitLabel(line.unit_snapshot)}</span></td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      <footer className="po-footer">
        <p className="po-summary text-sm">รวม {printed.length} รายการ · หน่วยนับตามทะเบียนน้ำยา</p>
        <div className="po-signature text-sm text-center mt-6">
          {/* eslint-disable-next-line @next/next/no-img-element -- signed snapshot is an inline PNG, already normalized on upload */}
          {header.signature_png_snapshot && <img className="po-signature-image" src={header.signature_png_snapshot} alt="ลายเซ็นผู้สั่งซื้อ" />}
          <p>ลงชื่อ ......................................................</p>
          <p>( {signerName} )</p>
          <p>ผู้สั่งซื้อ</p>
        </div>
        {confirmedAt && confirmedName && <div className="po-signature text-sm text-center mt-6" aria-label="ผู้แทนขาย">
          {/* eslint-disable-next-line @next/next/no-img-element -- immutable saved seller signature PNG */}
          {sellerSignature && <img className="po-signature-image" src={sellerSignature} alt="ลายเซ็นผู้แทนขาย" />}
          <p>ลงชื่อ ......................................................</p>
          <p>( {confirmedName} )</p>
          <p>ผู้แทนขาย</p>
        </div>}
      </footer>
    </article>

    <ConfirmDialog open={open} danger title={`ยกเลิกใบสั่งซื้อ ${header.po_number}?`} confirmLabel="ยกเลิกใบสั่งซื้อ" cancelLabel="ไม่ยกเลิก" pendingLabel="กำลังยกเลิก…"
      pending={pending} error={error} onClose={() => setOpen(false)} onConfirm={() => void cancel()}>
      <p>เลขที่และข้อมูลเดิมยังเก็บไว้ในประวัติ · หากต้องแก้ไข ให้สร้างใบสั่งซื้อใหม่</p>
    </ConfirmDialog>
  </main>;
}

function PoReceivingProgress({lines,received}:{lines:OrderLine[];received:{data:ReceivedQuantity[];error:boolean}}) {
  if(received.error) return <p className="error print-hide" role="alert">อ่านยอดรับเข้าจากใบส่งของไม่สำเร็จ</p>;
  const quantities=new Map(received.data.map(r=>[r.productId,Number(r.received)]));
  const rows=lines.filter(l=>Number(l.order_quantity)>0).map(l=>({line:l,ordered:Number(l.order_quantity),actual:quantities.get(l.product_id)??0}));
  const complete=rows.filter(r=>r.actual>=r.ordered).length;
  const any=rows.some(r=>r.actual>0);
  return <section className="surface print-hide p-4 grid gap-3" aria-label="ติดตามยอดรับเข้า">
    <div className="flex flex-wrap justify-between gap-2"><h3 className="font-semibold">ติดตามยอดรับเข้าจากใบส่งของ</h3><span className="badge">{rows.length&&complete===rows.length?'รับครบ':any?'รับเข้าบางส่วน':'รอรับเข้า'}</span></div>
    <p className="text-sm">รับครบ {complete}/{rows.length} รายการ · คำนวณจากยอดรับจริงของ Invoice ที่เชื่อมกับใบส่งของ หักรายการย้อนกลับแล้ว</p>
    <progress className="w-full h-2" value={complete} max={Math.max(1,rows.length)}/>
    <details><summary className="cursor-pointer font-medium text-sm">ดูจำนวนรับและค้างรับรายน้ำยา</summary>
      <div className="overflow-x-auto mt-2"><table className="w-full text-sm"><thead><tr><th className="text-left p-2">น้ำยา</th><th className="text-right p-2">สั่ง</th><th className="text-right p-2">รับแล้ว</th><th className="text-right p-2">ค้างรับ</th><th className="text-left p-2">หน่วย</th></tr></thead><tbody>{rows.map(r=><tr key={r.line.id} className="border-t border-line"><td className="p-2">{r.line.product_code_snapshot} · {r.line.product_name_snapshot}{r.actual>r.ordered&&<span className="block text-xs text-amber-700">รับเกินจำนวนสั่ง</span>}</td><td className="text-right p-2">{fmt(r.ordered)}</td><td className="text-right p-2">{fmt(r.actual)}</td><td className="text-right p-2">{fmt(Math.max(0,r.ordered-r.actual))}</td><td className="p-2">{unitLabel(r.line.unit_snapshot??'')}</td></tr>)}</tbody></table></div>
    </details>
  </section>;
}
