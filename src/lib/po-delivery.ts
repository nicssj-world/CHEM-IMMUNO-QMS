// Shared metadata for the delivery attachment UI and server routes.
export const DELIVERY_LIMIT = 4 * 1024 * 1024;
export const DELIVERY_BUCKET = 'ci-po-delivery-excel';
export type DeliveryFile = { key: string; filename: string; uploadedAt: string; size: number | null };
export type DeliveryFiles = { canRead: boolean; canUpload: boolean; files: DeliveryFile[]; error: boolean };
