import { getAccessContext, canMutate } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { deliveryFilename, deliveryUuid } from '@/lib/po-delivery-server';
import { EMPTY_INBOX, type NotificationInbox, type NotificationItem } from '@/lib/notifications';

export const dynamic='force-dynamic';
const headers={'Cache-Control':'private, no-store, max-age=0'};
const json=(data:unknown,status=200)=>Response.json(data,{status,headers});
export async function GET(request:Request) {
  const access=await getAccessContext();
  if(!access) return json({message:'กรุณาเข้าสู่ระบบ'},401);
  if(!access.warehouses.some(w=>canMutate(w.role))) return json(EMPTY_INBOX);
  const offset=Number(new URL(request.url).searchParams.get('offset')??0);
  if(!Number.isSafeInteger(offset)||offset<0||offset>2147483647) return json({message:'ไม่พบหน้า'},400);
  const client=await createClient();
  if(!client) return json({message:'ระบบแจ้งเตือนยังไม่พร้อม'},503);
  const {data,error}=await client.rpc('ci_notification_inbox',{p_offset:offset});
  if(error||!data||!Array.isArray(data.items)) return json({message:'โหลดการแจ้งเตือนไม่สำเร็จ'},503);
  const inbox=data as NotificationInbox;
  const items=inbox.items.flatMap((item:NotificationItem)=>{
    const filename=deliveryFilename(item.fileKey);
    return filename?[{...item,filename}]:[];
  });
  return json({...inbox,items});
}
export async function POST(request:Request) {
  if(request.headers.get('sec-fetch-site')==='cross-site') return json({message:'ไม่มีสิทธิ์'},403);
  const origin=request.headers.get('origin');
  if(origin&&origin!==new URL(request.url).origin) return json({message:'ไม่มีสิทธิ์'},403);
  const access=await getAccessContext();
  if(!access) return json({message:'กรุณาเข้าสู่ระบบ'},401);
  if(!access.warehouses.some(w=>canMutate(w.role))) return json({message:'ไม่มีสิทธิ์'},403);
  const body=await request.json().catch(()=>null);
  if(!body||typeof body!=='object'||(!Object.hasOwn(body,'id'))||(body.id!==null&&(typeof body.id!=='string'||!deliveryUuid.test(body.id)))) return json({message:'ไม่พบการแจ้งเตือน'},400);
  const client=await createClient();
  if(!client) return json({message:'ระบบแจ้งเตือนยังไม่พร้อม'},503);
  const {data,error}=await client.rpc('ci_notification_mark_read',{p_id:body.id});
  if(error) return json({message:'บันทึกสถานะอ่านไม่สำเร็จ'},503);
  return json({changed:data});
}
