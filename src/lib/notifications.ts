import { deliveryReceiveHref } from './po-delivery';
export type NotificationItem = {
  id:string;kind:'po_delivery_uploaded';poId:string;poNumber:string;fileKey:string;filename:string;
  actorName:string|null;createdAt:string;readAt:string|null;
  status:'pending'|'draft'|'partial'|'received'|'cancelled';invoiceId:string|null;draftId:string|null;
};
export type NotificationInbox = {topic:string|null;items:NotificationItem[];total:number;unread:number};
export const NOTIFICATION_PAGE_SIZE=30;
export const EMPTY_INBOX:NotificationInbox={topic:null,items:[],total:0,unread:0};
export const notificationStatusLabels={pending:'รอรับเข้า',draft:'กำลังรับเข้า',partial:'รับเข้าบางส่วน',received:'รับเข้าแล้ว',cancelled:'ยกเลิก'} as const;
export function notificationHref(item:NotificationItem) {
  if(item.status!=='cancelled') {
    if(item.invoiceId) return '/receive?invoice='+encodeURIComponent(item.invoiceId);
    if(item.draftId) return '/receive?draft='+encodeURIComponent(item.draftId);
    if(item.status==='pending'&&item.filename.toLowerCase().endsWith('.xlsx')) return deliveryReceiveHref(item.poId,item.fileKey);
  }
  return '/purchase-orders/'+encodeURIComponent(item.poId);
}
