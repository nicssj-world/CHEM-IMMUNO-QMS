import { randomUUID } from 'node:crypto';
import { getAccessContext } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { DELIVERY_BUCKET, DELIVERY_LIMIT } from '@/lib/po-delivery';
import { deliveryFilename, deliveryKey, deliveryMime, deliveryUuid } from '@/lib/po-delivery-server';

export const runtime='nodejs';
const noStore={'Cache-Control':'private, no-store'};
const fail=(status:number,message:string)=>Response.json({message},{status,headers:noStore});

export async function POST(request:Request,{params}:{params:Promise<{id:string}>}) {
  if (request.headers.get('sec-fetch-site')==='cross-site') return fail(403,'ไม่มีสิทธิ์แนบไฟล์');
  if (!await getAccessContext()) return fail(401,'กรุณาเข้าสู่ระบบ');
  const {id}=await params;
  if (!deliveryUuid.test(id)) return fail(404,'ไม่พบใบสั่งซื้อ');
  const client=await createClient();
  if (!client) return fail(503,'ระบบจัดเก็บไฟล์ยังไม่พร้อม');
  const permission=await client.rpc('ci_po_delivery_access',{p_id:id,p_upload:true});
  if (permission.error) return fail(503,'ตรวจสอบสิทธิ์ไม่สำเร็จ กรุณาลองใหม่');
  if (permission.data!==true) return fail(403,'เฉพาะผู้แทนที่ยืนยันใบสั่งซื้อหรือ Admin ที่มีสิทธิ์ครบทุกคลังเท่านั้นที่แนบไฟล์ได้หลังยืนยัน');
  if (Number(request.headers.get('content-length')??0)>DELIVERY_LIMIT+65536) return fail(413,'ไฟล์ต้องมีขนาดไม่เกิน 4 MB');
  try {
    const form=await request.formData();
    const file=form.get('file');
    if (!(file instanceof File) || file.size===0 || file.size>DELIVERY_LIMIT) return fail(400,'เลือกไฟล์ Excel ขนาดไม่เกิน 4 MB');
    const bytes=new Uint8Array(await file.arrayBuffer());
    const mime=deliveryMime(file.name,bytes);
    const key=deliveryKey(file.name,randomUUID());
    if (!mime || !key) return fail(400,'ไฟล์ไม่ถูกต้อง กรุณาเลือก .xlsx หรือ .xls และใช้ชื่อไฟล์ไม่ยาวเกินไป');
    const upload=await client.storage.from(DELIVERY_BUCKET).upload(id.toLowerCase()+'/'+key,bytes,{contentType:mime,upsert:false});
    if (upload.error) return fail(400,'แนบใบส่งของไม่สำเร็จ กรุณาตรวจสอบสิทธิ์และลองใหม่');
    return Response.json({ok:true},{headers:noStore});
  } catch {return fail(400,'อ่านไฟล์ไม่สำเร็จ กรุณาลองใหม่');}
}

export async function GET(request:Request,{params}:{params:Promise<{id:string}>}) {
  if (!await getAccessContext()) return fail(401,'กรุณาเข้าสู่ระบบ');
  const {id}=await params;
  const key=new URL(request.url).searchParams.get('file')??'';
  const filename=deliveryFilename(key);
  if (!deliveryUuid.test(id) || !filename) return fail(404,'ไม่พบเอกสาร');
  const client=await createClient();
  if (!client) return fail(503,'ระบบจัดเก็บไฟล์ยังไม่พร้อม');
  const permission=await client.rpc('ci_po_delivery_access',{p_id:id,p_upload:false});
  if (permission.error) return fail(503,'ตรวจสอบสิทธิ์ไม่สำเร็จ');
  if (permission.data!==true) return fail(404,'ไม่พบเอกสาร');
  const signed=await client.storage.from(DELIVERY_BUCKET).createSignedUrl(id.toLowerCase()+'/'+key,60,{download:filename});
  if (signed.error || !signed.data) return fail(404,'ไม่พบเอกสารหรือไม่สามารถดาวน์โหลดได้');
  return new Response(null,{status:302,headers:{...noStore,Location:signed.data.signedUrl}});
}
