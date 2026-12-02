import type { SupabaseClient } from '@supabase/supabase-js';
import { DELIVERY_BUCKET, DELIVERY_LIMIT, type DeliveryFiles, type DeliveryReceipt, type DeliveryQueueItem, type ReceivedQuantity } from './po-delivery';

const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const xlsMime = 'application/vnd.ms-excel';
export const deliveryUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const keyPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}_([A-Za-z0-9_-]{1,200})$/i;
function validName(name: string) {
  return Boolean(name && /\.(xlsx|xls)$/i.test(name) && !/[\\/\x00-\x1f\x7f]/.test(name) && Buffer.byteLength(name,'utf8') <= 150);
}
export function deliveryKey(filename: string, id: string) {
  if (!validName(filename) || !deliveryUuid.test(id)) return null;
  return id.toLowerCase() + '_' + Buffer.from(filename,'utf8').toString('base64url');
}
export function deliveryFilename(key: string) {
  const match = keyPattern.exec(key);
  if (!match) return null;
  const filename = Buffer.from(match[1],'base64url').toString('utf8');
  return validName(filename) && Buffer.from(filename,'utf8').toString('base64url') === match[1] ? filename : null;
}
export function deliveryMime(name: string, bytes: Uint8Array): string | null {
  if (!validName(name) || bytes.length === 0 || bytes.length > DELIVERY_LIMIT) return null;
  const signature = /\.xlsx$/i.test(name) ? [80,75,3,4] : [208,207,17,224,161,177,26,225];
  if (!signature.every((value,index) => bytes[index] === value)) return null;
  return /\.xlsx$/i.test(name) ? xlsxMime : xlsMime;
}
export async function loadDeliveryFiles(client: SupabaseClient, id: string): Promise<DeliveryFiles> {
  const [read,upload] = await Promise.all([
    client.rpc('ci_po_delivery_access',{p_id:id,p_upload:false}),
    client.rpc('ci_po_delivery_access',{p_id:id,p_upload:true}),
  ]);
  if (read.error || upload.error) return {canRead:false,canUpload:false,files:[],error:true};
  if (read.data !== true) return {canRead:false,canUpload:false,files:[],error:false};
  const result: DeliveryFiles = {canRead:true,canUpload:upload.data===true,files:[],error:false};
  for (let offset=0; ; offset+=100) {
    const {data,error}=await client.storage.from(DELIVERY_BUCKET).list(id,{limit:100,offset,sortBy:{column:'name',order:'asc'}});
    if (error || !data) return {...result,error:true};
    for (const item of data) {
      const filename=deliveryFilename(item.name);
      if (filename && item.id && item.created_at) result.files.push({key:item.name,filename,uploadedAt:item.created_at,size:typeof item.metadata?.size==='number'?item.metadata.size:null});
    }
    if (data.length<100) break;
  }
  result.files.sort((a,b)=>b.uploadedAt.localeCompare(a.uploadedAt));
  const queue=await loadDeliveryQueue(client,id);
  return {...result,receipts:queue.data,receiptError:queue.error};
}

export async function loadDeliveryQueue(client: SupabaseClient, orderId?: string, invoiceId?: string) {
  const {data,error}=await client.rpc('ci_po_delivery_queue',{p_id:orderId??null,p_invoice:invoiceId??null});
  if(error || !Array.isArray(data)) return {data:[] as DeliveryQueueItem[],error:true};
  const items=(data as DeliveryReceipt[]).flatMap(item=>{
    const filename=deliveryFilename(item.key);
    return filename ? [{...item,filename}] : [];
  });
  return {data:items,error:false};
}
export async function loadPoReceivedQuantities(client: SupabaseClient, id: string) {
  const {data,error}=await client.rpc('ci_po_received_quantities',{p_id:id});
  return {data:(Array.isArray(data)?data:[]) as ReceivedQuantity[],error:Boolean(error)};
}
