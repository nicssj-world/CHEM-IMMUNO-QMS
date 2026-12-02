'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname,useRouter } from 'next/navigation';
import { Bell, CheckCheck, ChevronLeft, ChevronRight, FileSpreadsheet, X } from 'lucide-react';
import { createClient } from '@supabase/supabase-js';
import { EMPTY_INBOX,NOTIFICATION_PAGE_SIZE,notificationHref,notificationStatusLabels,type NotificationInbox,type NotificationItem } from '@/lib/notifications';
import { formatThaiDateTime } from '@/lib/format';

export function NotificationBell() {
  const router=useRouter(),pathname=usePathname();
  const [inbox,setInbox]=useState<NotificationInbox>(EMPTY_INBOX);
  const [open,setOpen]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(false),[offset,setOffset]=useState(0);
  const [live,setLive]=useState(false);
  const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null);
  const request=useRef<AbortController|null>(null),activeOffset=useRef(0);
  const refresh=useCallback(async(nextOffset=activeOffset.current):Promise<void>=>{
    request.current?.abort();
    const controller=new AbortController();
    request.current=controller;
    try {
      const load=async(pageOffset:number)=>{
        const res=await fetch('/api/notifications?offset='+pageOffset,{cache:'no-store',signal:controller.signal});
        if(!res.ok) throw new Error('load');
        return await res.json() as NotificationInbox;
      };
      let data=await load(nextOffset);
      if(controller.signal.aborted)return;
      if(nextOffset>0&&data.items.length===0){
        nextOffset=0;
        data=await load(0);
        if(controller.signal.aborted)return;
      }
      activeOffset.current=nextOffset;setOffset(nextOffset);setInbox(data);setError('');
    } catch {
      if(!controller.signal.aborted)setError('โหลดการแจ้งเตือนไม่สำเร็จ กรุณาลองใหม่');
    }
  },[]);
  useEffect(()=>{
    void refresh(0);
    const update=()=>{if(document.visibilityState==='visible')void refresh();};
    window.addEventListener('focus',update);
    document.addEventListener('visibilitychange',update);
    return ()=>{request.current?.abort();window.removeEventListener('focus',update);document.removeEventListener('visibilitychange',update);};
  },[refresh,pathname]);
  useEffect(()=>{
    const topic=inbox.topic,url=process.env.NEXT_PUBLIC_SUPABASE_URL,key=process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    if(!topic||!url||!key)return;
    // This separate anonymous Realtime client has no session or bearer token.
    // Private capability channel emits only an empty wake signal.
    const client=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
    let disposed=false;
    const channel=client.channel(topic,{config:{private:true}})
      .on('broadcast',{event:'changed'},()=>{if(!disposed)void refresh();})
      .subscribe(status=>{if(disposed)return;setLive(status==='SUBSCRIBED');if(status==='SUBSCRIBED')void refresh();});
    return ()=>{disposed=true;void client.removeChannel(channel);};
  },[inbox.topic,refresh]);
  useEffect(()=>{
    if(!open)return;
    const outside=(e:PointerEvent)=>{if(!root.current?.contains(e.target as Node))setOpen(false);};
    const escape=(e:KeyboardEvent)=>{if(e.key==='Escape'){setOpen(false);trigger.current?.focus();}};
    document.addEventListener('pointerdown',outside);document.addEventListener('keydown',escape);
    return ()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',escape);};
  },[open]);
  async function mark(id:string|null,item?:NotificationItem) {
    if(busy)return;
    setBusy(true);
    try {
      const res=await fetch('/api/notifications',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id})});
      if(!res.ok)throw new Error('mark');
      await refresh();
      if(item){setOpen(false);router.push(notificationHref(item));}
    } catch {setError('บันทึกสถานะอ่านไม่สำเร็จ กรุณาลองใหม่');}
    finally {setBusy(false);}
  }
  return <div ref={root} className="notification-bell print-hide shrink-0">
    <button ref={trigger} type="button" className="notification-trigger" aria-label={'การแจ้งเตือน'+(inbox.unread?' ยังไม่อ่าน '+inbox.unread+' รายการ':'')} aria-expanded={open} aria-controls="notification-panel" onClick={()=>{setOpen(v=>!v);if(!open)void refresh(0);}}>
      <Bell size={21} aria-hidden/>
      {inbox.unread>0&&<span className="notification-count">{inbox.unread>99?'99+':inbox.unread}</span>}
    </button>
    <span className="sr-only" role="status" aria-live="polite">ยังไม่ได้อ่าน {inbox.unread} รายการ</span>
    {open&&<section id="notification-panel" className="notification-panel" aria-label="การแจ้งเตือน">
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-line">
        <h2 className="font-bold">การแจ้งเตือน</h2>
        <div className="flex items-center gap-2">
          <button type="button" className="notification-read-all" disabled={busy||!inbox.unread} onClick={()=>void mark(null)}><CheckCheck size={16} aria-hidden/> อ่านทั้งหมด</button>
          <button type="button" className="notification-close" aria-label="ปิดการแจ้งเตือน" onClick={()=>{setOpen(false);trigger.current?.focus();}}><X size={19} aria-hidden/></button>
        </div>
      </div>
      {!live&&inbox.topic&&<p className="muted text-xs px-4 py-2 border-b border-line">ยังไม่ได้เชื่อมต่อการแจ้งเตือนทันที · โหลดรายการใหม่เมื่อเปิดกระดิ่ง</p>}
      {error&&<div className="p-3"><p className="error text-sm" role="alert">{error}</p><button type="button" className="button secondary text-sm mt-2" onClick={()=>void refresh()}>ลองใหม่</button></div>}
      <div className="notification-list">
        {inbox.items.map(item=><button type="button" key={item.id} className={'notification-item '+(!item.readAt?'notification-unread':'')} disabled={busy} onClick={()=>void mark(item.id,item)}>
          <span className="notification-file-icon"><FileSpreadsheet size={22} aria-hidden/></span>
          <span className="min-w-0 flex-1 grid gap-1">
            <span className="font-semibold text-sm">ได้รับใบส่งของใหม่</span>
            <span className="text-sm break-words">{item.actorName??'ผู้แนบไฟล์'} · {item.poNumber}</span>
            <span className="muted text-xs break-all">{item.filename}</span>
            <span className="flex flex-wrap justify-between items-center gap-1"><span className="muted text-xs">{formatThaiDateTime(item.createdAt)}</span><span className="text-xs font-semibold text-[var(--blue)]">{notificationStatusLabels[item.status]} <ChevronRight size={12} className="inline" aria-hidden/></span></span>
          </span>
          {!item.readAt&&<span className="notification-dot" aria-label="ยังไม่ได้อ่าน"/>}
        </button>)}
        {!inbox.items.length&&!error&&<p className="muted text-sm text-center p-6">ยังไม่มีการแจ้งเตือน</p>}
      </div>
      {inbox.total>NOTIFICATION_PAGE_SIZE&&<div className="flex items-center justify-between border-t border-line px-3 py-2 text-xs">
        <button type="button" className="notification-close" aria-label="หน้าก่อนหน้า" disabled={busy||offset===0} onClick={()=>void refresh(Math.max(0,offset-NOTIFICATION_PAGE_SIZE))}><ChevronLeft size={19} aria-hidden/></button>
        <span>{offset+1}–{Math.min(offset+NOTIFICATION_PAGE_SIZE,inbox.total)} จาก {inbox.total}</span>
        <button type="button" className="notification-close" aria-label="หน้าถัดไป" disabled={busy||offset+NOTIFICATION_PAGE_SIZE>=inbox.total} onClick={()=>void refresh(offset+NOTIFICATION_PAGE_SIZE)}><ChevronRight size={19} aria-hidden/></button>
      </div>}
    </section>}
  </div>;
}
