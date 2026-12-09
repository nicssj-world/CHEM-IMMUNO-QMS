// Shared metadata for the delivery attachment UI and server routes.
export const DELIVERY_LIMIT = 4 * 1024 * 1024;
export const DELIVERY_BUCKET = 'ci-po-delivery-excel';
export type DeliveryFile = { key: string; filename: string; uploadedAt: string; size: number | null };
export type DeliveryFiles = { canRead: boolean; canUpload: boolean; files: DeliveryFile[]; error: boolean; receipts?: DeliveryReceipt[]; receiptError?: boolean };

// A file is imported once; status is derived from its linked draft and Invoice.
export type DeliveryReceipt = {
  orderId: string; poNumber: string; key: string; uploadedAt: string | null; uploaderName: string | null;
  canReceive: boolean; status: 'pending' | 'draft' | 'received' | 'cancelled';
  draftId: string | null; draftOwner: string | null; invoiceId: string | null; invoiceNumber: string | null;
  invoiceStatus: string | null; vendorId: string | null; outstanding: boolean;
};
export type DeliveryQueueItem = DeliveryReceipt & { filename: string };
export type ReceivedQuantity = { productId: string; received: number | string };
export const deliveryReceiveHref = (orderId: string, key: string) =>
  '/receive?po='+encodeURIComponent(orderId)+'&delivery='+encodeURIComponent(key);
export function deliveryReceiptLabel(item: DeliveryReceipt | undefined) {
  if (!item || item.status === 'pending') return 'รอรับเข้า';
  if (item.status === 'draft') return 'กำลังรับเข้า';
  if (item.status === 'cancelled' || item.invoiceStatus === 'cancelled') return 'ยกเลิก';
  return item.outstanding && item.invoiceStatus === 'open' ? 'รับเข้าบางส่วน' : 'รับเข้าแล้ว';
}
