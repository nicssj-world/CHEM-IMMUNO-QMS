'use server';

import { revalidatePath } from 'next/cache';
import { requireAccess, canMutate } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { logUserMessage } from '@/lib/messages';
import type { IssueDraft } from '@/lib/issue-cart';

export type IssueGroupInputLine = {
  product_id: string; lot_id: string; location_id: string; quantity: number;
  override_reason?: string | null;
};
export type IssueGroupInput = {
  client_key: string; purpose: string; lines: IssueGroupInputLine[];
};
export type IssueGroupResult = { ok: true; id: string } | { ok: false; message: string };
const purposes = new Set(['Routine','QC','Calibration','Verification/Validation','Repeat/Troubleshooting','Waste','Other']);
async function authenticatedClient() {
  const access = await requireAccess();
  const client = await createClient();
  return { access, client };
}
function validate(input: IssueGroupInput) {
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(input.client_key)) return 'กรุณาเริ่มรายการใหม่';
  if (!purposes.has(input.purpose)) return 'กรุณาเลือกวัตถุประสงค์การเบิก';
  if (!Array.isArray(input.lines) || input.lines.length<1 || input.lines.length>100) return 'รายการเบิกต้องมี 1–100 แถว';
  const seen = new Set<string>();
  for (const line of input.lines) {
    if (!line.product_id || !line.lot_id || !line.location_id || !Number.isSafeInteger(line.quantity) || line.quantity<1 || line.quantity>1000000) return 'ตรวจสอบสินค้า LOT ตำแหน่งและจำนวนที่เบิก';
    const key = line.lot_id+':'+line.location_id;
    if (seen.has(key)) return 'พบสินค้า LOT และตำแหน่งซ้ำ กรุณารวมเป็นรายการเดียว';
    seen.add(key);
    if (line.override_reason && line.override_reason.length>500) return 'เหตุผลที่เลือก LOT อื่นยาวเกินไป';
  }
  return '';
}
function refreshIssue() { for (const p of ['/issue','/stock','/movements','/']) revalidatePath(p); }
export async function createIssueGroup(input: IssueGroupInput, immediate=false): Promise<IssueGroupResult> {
  const problem = validate(input);
  if (problem) return {ok:false,message:problem};
  const {access,client} = await authenticatedClient();
  if (!client || !access.warehouses.some(w=>canMutate(w.role))) return {ok:false,message:'ไม่มีสิทธิ์สร้างรายการเบิก'};
  const {data,error}=await client.rpc(immediate?'ci_issue_group_now':'ci_create_issue_group',{p_data:input});
  if (error || typeof data!=='string') return {ok:false,message:logUserMessage('issue-groups',error,'ไม่สามารถบันทึกรายการเบิกได้ โปรดตรวจ Stock อีกครั้ง')};
  if(!immediate)await client.from('ci_issue_drafts').delete().eq('user_id',access.userId).eq('client_key',input.client_key);
  refreshIssue();
  return {ok:true,id:data};
}
export async function setIssueLinePicked(groupId:string,lineId:string,picked:boolean):Promise<{ok:boolean;message?:string}> {
  const {client}=await authenticatedClient();
  if (!client) return {ok:false,message:'ไม่สามารถเชื่อมต่อฐานข้อมูล'};
  const {error}=await client.rpc('ci_set_issue_group_picked',{p_group:groupId,p_line:lineId,p_picked:picked});
  if (error) return {ok:false,message:logUserMessage('issue-pick',error,'บันทึกการหยิบสินค้าไม่สำเร็จ')};
  revalidatePath('/issue/groups/'+groupId);
  return {ok:true};
}
export async function completeIssueGroup(groupId:string):Promise<{ok:boolean;message?:string}> {
  const {client}=await authenticatedClient();
  if (!client) return {ok:false,message:'ไม่สามารถเชื่อมต่อฐานข้อมูล'};
  const {error}=await client.rpc('ci_complete_issue_group',{p_group:groupId});
  if (error) return {ok:false,message:logUserMessage('issue-close',error,'ปิดรายการไม่ได้ ตรวจ FEFO หรือยอดคงเหลือล่าสุด')};
  refreshIssue();
  revalidatePath('/issue/groups/'+groupId);
  return {ok:true};
}
export async function cancelIssueGroup(groupId:string):Promise<{ok:boolean;message?:string}> {
  const {client}=await authenticatedClient();
  if (!client) return {ok:false,message:'ไม่สามารถเชื่อมต่อฐานข้อมูล'};
  const {error}=await client.rpc('ci_cancel_issue_group',{p_group:groupId});
  if (error) return {ok:false,message:logUserMessage('issue-cancel',error,'ไม่สามารถยกเลิกรายการได้')};
  refreshIssue();
  revalidatePath('/issue/groups/'+groupId);
  return {ok:true};
}

/** Hard-delete only a still-unposted picking plan; the RPC rejects closed or posted groups. */
export async function deleteIssueGroup(groupId:string):Promise<{ok:true}|{ok:false;message:string}> {
  const {client}=await authenticatedClient();
  if (!client) return {ok:false,message:'ไม่สามารถเชื่อมต่อฐานข้อมูล'};
  if(!/^[0-9a-f-]{36}$/i.test(groupId))return {ok:false,message:'รหัสรายการเบิกไม่ถูกต้อง'};
  const {error}=await client.rpc('ci_delete_issue_group',{p_group:groupId});
  if (error) return {ok:false,message:logUserMessage('issue-delete',error,'ลบรายการไม่ได้ ตรวจสอบว่าไม่ได้ปิดเบิกแล้ว')};
  refreshIssue();
  revalidatePath('/issue/groups/'+groupId);
  return {ok:true};
}

export async function saveIssueDraft(draft:IssueDraft):Promise<{ok:true;savedAt:string}|{ok:false;message:string}>{
 const {access,client}=await authenticatedClient();
 if(!client||!access.warehouses.some(w=>canMutate(w.role)))return {ok:false,message:'ไม่มีสิทธิ์บันทึกร่าง'};
 if(!draft||!Array.isArray(draft.lines)||draft.lines.length>100||!purposes.has(draft.purpose)||
    !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(draft.clientKey)||JSON.stringify(draft).length>200000)
   return {ok:false,message:'ข้อมูลฉบับร่างไม่ถูกต้อง'};
 const allowed=new Set(access.warehouses.filter(w=>canMutate(w.role)).map(w=>Number(w.id)));
 if(draft.lines.some(x=>!x||!allowed.has(Number(x.warehouse_id))))return {ok:false,message:'มีรายการที่ไม่มีสิทธิ์เบิก'};
 const savedAt=new Date().toISOString();
 const {error}=await client.from('ci_issue_drafts').upsert({user_id:access.userId,client_key:draft.clientKey,
   payload:{lines:draft.lines,purpose:draft.purpose,clientKey:draft.clientKey,savedAt},saved_at:savedAt});
 if(error)return {ok:false,message:logUserMessage('issue-draft',error,'บันทึกร่างไม่สำเร็จ กรุณาลองอีกครั้ง')};
 return {ok:true,savedAt};
}
export async function editIssueGroup(id:string,updatedAt:string,input:IssueGroupInput):Promise<IssueGroupResult>{
 const problem=validate(input);
 if(problem)return {ok:false,message:problem};
 if(!/^[0-9a-f-]{36}$/i.test(id)||!Number.isFinite(Date.parse(updatedAt)))return {ok:false,message:'ข้อมูลใบเบิกไม่ถูกต้อง'};
 const {access,client}=await authenticatedClient();
 if(!client||!access.warehouses.some(w=>canMutate(w.role)))return {ok:false,message:'ไม่มีสิทธิ์แก้ไขรายการเบิก'};
 const {data,error}=await client.rpc('ci_edit_issue_group',{p_group:id,p_expected:updatedAt,p_data:input});
 if(error||typeof data!=='string')return {ok:false,message:logUserMessage('issue-edit',error,'แก้ไขรายการไม่สำเร็จ ตรวจสอบสถานะและ Stock ล่าสุด')};
 refreshIssue();revalidatePath('/issue/groups/'+id);
 return {ok:true,id:data};
}
