'use server';

import { randomUUID } from 'node:crypto';
import { DELIVERY_BUCKET, DELIVERY_LIMIT } from '@/lib/po-delivery';
import { deliveryFilename, deliveryUuid, loadDeliveryQueue } from '@/lib/po-delivery-server';
import { readAll } from '@/lib/stock-count-data';
import ExcelJS from 'exceljs';
import { revalidatePath } from 'next/cache';
import { requireAccess, canMutate } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { mostRecentReceivedLocations } from '@/lib/recent-receive-location';
import { createReceivingWizardDraft, saveReceivingWizardDraft } from '@/app/actions/receiving-wizard';
import { DEFAULT_ASSESSMENT } from '@/lib/receipt-assessment';
import { buildImportedWizardLines, parseSupplierBillTable,
  type SupplierProductMatch } from '@/lib/supplier-bill-import';
import { resolveSupplierProducts, type UnmatchedSupplierProduct } from '@/lib/supplier-identifier';

export type SupplierExcelImportResult =
  | { ok: true; id: string; existingDraft?: boolean; existingInvoice?: boolean }
  | { ok: false; message: string }
  | { ok: false; needsResolution: true; message: string;
      invoiceNumber: string; totalRows: number; matchedRows: number;
      items: UnmatchedSupplierProduct[] };

export async function importSupplierExcelDraft(vendorId: string, file: File): Promise<SupplierExcelImportResult> {
  return importExcel(vendorId,file);
}

export async function importPoDeliveryDraft(vendorId:string,orderId:string,key:string):Promise<SupplierExcelImportResult> {
  if(!deliveryUuid.test(orderId) || !deliveryFilename(key)) return {ok:false,message:'ไม่พบไฟล์ใบส่งของ'};
  const access=await requireAccess();
  const client=await createClient();
  if(!client || !access.warehouses.some(w=>canMutate(w.role))) return {ok:false,message:'ไม่มีสิทธิ์รับน้ำยาเข้าคลัง'};
  const queue=await loadDeliveryQueue(client,orderId.toLowerCase());
  const item=queue.data.find(x=>x.key===key);
  if(queue.error || !item?.canReceive) return {ok:false,message:'ไม่มีสิทธิ์รับเข้าจากใบสั่งซื้อนี้'};
  if(item.invoiceId) return {ok:true,id:item.invoiceId,existingInvoice:true};
  if(item.draftId) return {ok:true,id:item.draftId,existingDraft:true};
  if(item.status==='draft') return {ok:false,message:'เจ้าหน้าที่ '+(item.draftOwner??'คนอื่น')+' กำลังรับเข้าใบส่งของนี้'};
  if(!item.filename.toLowerCase().endsWith('.xlsx')) return {ok:false,message:'ไฟล์ .xls ต้องบันทึกเป็น .xlsx ก่อนจึงจะนำเข้าระบบรับเข้าได้'};
  const downloaded=await client.storage.from(DELIVERY_BUCKET).download(orderId.toLowerCase()+'/'+key);
  if(downloaded.error || !downloaded.data) return {ok:false,message:'อ่านไฟล์ใบส่งของไม่สำเร็จ'};
  if(downloaded.data.size>DELIVERY_LIMIT) return {ok:false,message:'ไฟล์มีขนาดเกิน 4 MB'};
  return importExcel(vendorId,new File([downloaded.data],item.filename),{orderId,key,poNumber:item.poNumber});
}

async function importExcel(
  vendorId: string, file: File, source?:{orderId:string;key:string;poNumber:string},
): Promise<SupplierExcelImportResult> {
  if (!vendorId || !file || !file.name.toLowerCase().endsWith('.xlsx') ||
    file.size === 0 || file.size > (source ? DELIVERY_LIMIT : 2 * 1024 * 1024))
    return { ok: false, message: source?'กรุณาเลือกผู้ขายและไฟล์ .xlsx ขนาดไม่เกิน 4 MB':'กรุณาเลือกผู้ขายและไฟล์ Excel (.xlsx) ขนาดไม่เกิน 2 MB' };

  const access = await requireAccess();
  const client = await createClient();
  const warehouseIds = access.warehouses.filter(warehouse => canMutate(warehouse.role))
    .map(warehouse => Number(warehouse.id));
  if (!client || warehouseIds.length === 0)
    return { ok: false, message: 'ไม่มีสิทธิ์รับน้ำยาเข้าคลัง' };

  const { data: vendor, error: vendorError } = await client.from('ci_vendors')
    .select('id').eq('id', vendorId).eq('active', true).maybeSingle();
  if (vendorError || !vendor) return { ok: false, message: 'ไม่พบผู้ขายที่ใช้งานอยู่' };

  let table: unknown[][];
  try {
    const book = new ExcelJS.Workbook();
    // ExcelJS and Node 22 expose incompatible Buffer generic declarations; bytes are a real Node Buffer.
    await book.xlsx.load(Buffer.from(await file.arrayBuffer()) as unknown as Parameters<typeof book.xlsx.load>[0]);
    const sheet = book.getWorksheet('Bill') ?? book.worksheets[0];
    if (!sheet || sheet.rowCount > 501)
      return { ok: false, message: 'ไฟล์ต้องมี Worksheet Bill และรายการไม่เกิน 500 แถว' };
    table = [];
    for (let n = 1; n <= sheet.rowCount; n++) {
      const row = sheet.getRow(n);
      table.push(Array.from({ length: 9 }, (_, index) => {
        const cell = row.getCell(index + 1);
        const value = cell.value;
        if (value instanceof Date || typeof value === 'number' || typeof value === 'string')
          return value;
        // Formula cells with cached results are accepted only when the result is scalar.
        if (value && typeof value === 'object' && 'result' in value) {
          const result = value.result;
          return result instanceof Date || typeof result === 'number' || typeof result === 'string'
            ? result : '';
        }
        return cell.text;
      }));
    }
  } catch {
    return { ok: false, message: 'อ่านไฟล์ Excel ไม่สำเร็จ กรุณาใช้รูปแบบเดียวกับไฟล์ Bill ตัวอย่าง' };
  }
  const parsed = parseSupplierBillTable(table);
  if (!parsed.ok) return parsed;
  const bill = parsed.bill;
  // Customer PO is the supplier's reference, not the internal purchase order number.
  // The selected order and stored attachment identify the order; do not compare these numbers.
  if(source && bill.rows.some(row=>row.customerPo.trim().toLowerCase()==='consignment'))
    return {ok:false,message:'ใบส่งของ Consignment ไม่สามารถรับเข้าจากใบสั่งซื้อได้'};
  const { data: alreadyReceived, error: duplicateError } = await client.from('ci_invoices')
    .select('id').eq('vendor_id', vendorId).eq('invoice_number', bill.invoiceNumber)
    .neq('status', 'cancelled').limit(1).maybeSingle();
  if (duplicateError) return { ok: false, message: 'ตรวจสอบ Invoice ซ้ำไม่สำเร็จ' };
  if (alreadyReceived && !source) return { ok: false, message: 'Invoice นี้รับเข้าแล้ว กรุณาเปิดประวัติ Invoice เดิม (ห้าม Import ซ้ำ)' };

  // Validate every identifier against APPROVED master-data mappings. Do not create
  // products or silently guess on two different identifiers pointing to different products.
  const [productsQuery, identifiersQuery, locationsQuery] = await Promise.all([
    readAll<SupplierProductMatch>((from,to)=>client.from('ci_products')
      .select('id,warehouse_id,product_code,display_name,default_location_id',{count:'exact'})
      .eq('active', true).in('warehouse_id', warehouseIds).order('id').range(from,to)),
    readAll<{product_id:string;kind:string;value:string;approved:boolean}>((from,to)=>client.from('ci_product_identifiers')
      .select('product_id,kind,value,approved',{count:'exact'}).eq('approved', true)
      .in('kind', ['REF_CURRENT', 'REF_LEGACY', 'MANUFACTURER_BARCODE', 'OTHER']).order('product_id').order('kind').order('value').range(from,to)),
    readAll<{id:string;warehouse_id:number}>((from,to)=>client.from('ci_locations').select('id,warehouse_id',{count:'exact'})
      .eq('active', true).in('warehouse_id', warehouseIds).order('id').range(from,to)),
  ]);
  if (productsQuery.error || identifiersQuery.error || locationsQuery.error ||
    !productsQuery.data || !identifiersQuery.data || !locationsQuery.data)
    return { ok: false, message: 'ตรวจสอบทะเบียนสินค้าและ Location ไม่สำเร็จ' };

  const products = new Map<string, SupplierProductMatch>(
    (productsQuery.data as SupplierProductMatch[]).map(product => [product.id, product]));
  const locationWarehouse = new Map(locationsQuery.data.map(loc => [loc.id, loc.warehouse_id]));
  const resolution = resolveSupplierProducts(bill.rows,
    identifiersQuery.data.map(item => ({ ...item, approved: Boolean(item.approved) })),
    products);
  if (resolution.issues.length) {
    return { ok: false, needsResolution: true,
      message: 'พบสินค้าที่ต้องตรวจสอบทะเบียน กรุณาจับคู่ให้ครบก่อนสร้าง Draft',
      invoiceNumber: bill.invoiceNumber, totalRows: bill.rows.length,
      matchedRows: resolution.matched.size, items: resolution.issues };
  }
  const matched = resolution.matched;

  // Reuse the same safe historical Location logic as the existing Receiving Wizard.
  // Reversed receipts and ambiguous latest locations must not be guessed.
  const recentLocations: Record<string, string> = {};
  const history = await client.from('ci_receipt_lines')
    .select('receipt_id,invoice_line_id,location_id,created_at,warehouse_id')
    .in('warehouse_id', warehouseIds).order('created_at', { ascending: false }).limit(500);
  if (!history.error && history.data?.length) {
    const lineIds = [...new Set(history.data.map(item => item.invoice_line_id))];
    const receiptIds = [...new Set(history.data.map(item => item.receipt_id))];
    const [invoiceLines, transactions] = await Promise.all([
      client.from('ci_invoice_lines').select('id,product_id').in('id', lineIds),
      client.from('ci_stock_transactions').select('id,receipt_id')
        .eq('kind', 'receive').in('receipt_id', receiptIds),
    ]);
    if (!invoiceLines.error && !transactions.error) {
      const transactionIds = (transactions.data ?? []).map(item => item.id);
      const reversed = transactionIds.length ? await client.from('ci_stock_transactions')
        .select('source_transaction_id').eq('kind', 'reversal')
        .in('source_transaction_id', transactionIds) : { data: [], error: null };
      if (!reversed.error) {
        const reversedIds = new Set((reversed.data ?? []).map(item => item.source_transaction_id));
        const reversedReceipts = new Set((transactions.data ?? [])
          .filter(item => reversedIds.has(item.id)).map(item => item.receipt_id));
        Object.assign(recentLocations, mostRecentReceivedLocations(
          history.data, invoiceLines.data ?? [], reversedReceipts,
          new Set([...matched.values()].map(product => product.id))));
      }
    }
  }
  const locationByProduct = new Map<string, string>();
  for (const product of matched.values()) {
    const suggestion = product.default_location_id || recentLocations[product.id];
    if (suggestion && locationWarehouse.get(suggestion) === product.warehouse_id)
      locationByProduct.set(product.id, suggestion);
  }

  const grouped = buildImportedWizardLines(bill.rows, matched, locationByProduct, randomUUID);
  if (!grouped.ok) return grouped;
  const header = { vendorId, invoiceNumber: bill.invoiceNumber,
    invoiceDate: bill.invoiceDate, poNumber: source?.poNumber ?? bill.poNumber };

  if(source) {
    const {data,error}=await client.rpc('ci_po_claim_delivery',{p_po:source.orderId,p_key:source.key,p_vendor:vendorId,p_number:bill.invoiceNumber,p_date:bill.invoiceDate,p_lines:grouped.lines,p_assessment:DEFAULT_ASSESSMENT});
    if(error || !data?.id) {
      const message=error?.message??'';
      return {ok:false,message:message.includes('CI_PO_DELIVERY_MANUAL_DRAFT')?'มีร่าง Invoice เดิมอยู่แล้ว กรุณาดำเนินการร่างเดิมให้เสร็จ แล้วกลับมาเชื่อมใบส่งของ (ไม่สร้างร่างซ้ำ)':message.includes('CI_PO_DELIVERY_DRAFT_BUSY')?'มีเจ้าหน้าที่คนอื่นกำลังรับเข้า Invoice นี้':message.includes('CI_PO_DELIVERY_BILL_CONFLICT')?'Invoice นี้เชื่อมกับ PO หรือข้อมูลผู้ขาย/วันที่อื่นอยู่แล้ว กรุณาตรวจสอบ Invoice เดิม':message.includes('CI_ACCESS_DENIED')?'ไม่มีสิทธิ์รับเข้าทุกคลังในใบส่งของ หรือมีน้ำยานอกกลุ่มคลังของ PO':'สร้างร่างจากใบส่งของไม่สำเร็จ กรุณาโหลดหน้าใหม่และลองอีกครั้ง'};
    }
    revalidatePath('/receive'); revalidatePath('/purchase-orders/'+source.orderId);
    return {ok:true,id:String(data.id),existingInvoice:data.existingInvoice===true,existingDraft:data.existingDraft===true};
  }

  // A submitted Invoice with the same number must never be imported again.
  // This RPC also enforces ownership, active vendor, and duplicate protection.
  const created = await createReceivingWizardDraft(header);
  if (!created.ok) return created;
  if (created.existingInvoice)
    return { ok: false, message: 'Invoice นี้รับเข้าแล้ว กรุณาเปิดประวัติ Invoice เดิม (ห้าม Import ซ้ำ)' };

  const { data: draft, error: draftError } = await client.from('ci_receive_wizard_drafts')
    .select('id,lines').eq('id', created.id).maybeSingle();
  if (draftError || !draft)
    return { ok: false, message: 'สร้าง Draft แล้วแต่ไม่สามารถตรวจสอบข้อมูลเดิมได้ กรุณาเปิดหน้าร่างอีกครั้ง' };
  if (Array.isArray(draft.lines) && draft.lines.length > 0)
    return { ok: true, id: created.id, existingDraft: true };

  const saved = await saveReceivingWizardDraft(created.id, header, grouped.lines, DEFAULT_ASSESSMENT, 2);
  if (!saved.ok)
    return { ok: false, message: 'สร้าง Draft แล้วแต่บันทึกรายการไม่สำเร็จ: ' + saved.message };
  revalidatePath('/receive');
  return { ok: true, id: created.id };
}
