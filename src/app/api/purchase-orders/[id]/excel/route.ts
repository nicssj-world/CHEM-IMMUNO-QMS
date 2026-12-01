import { getAccessContext } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { loadOrder } from '@/lib/purchase-order-data';
import { buildPurchaseOrderWorkbook } from '@/lib/purchase-order-workbook';
import { purchaseOrderFilename } from '@/lib/purchase-orders';

export const runtime = 'nodejs';

const noStore = { 'Cache-Control': 'private, no-store' };
const unavailable = (status: number) => new Response(null, { status, headers: noStore });

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const access = await getAccessContext();
  if (!access) return unavailable(401);
  const { id } = await params;
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) return unavailable(404);
  const client = await createClient();
  if (!client) return unavailable(503);
  try {
    // The same session-bound client and RLS-backed loader used by the document page.
    const { data, error } = await loadOrder(client, id);
    if (error) return unavailable(500);
    if (!data || data.header.status === 'draft' || !data.header.po_number) return unavailable(404);
    const bytes = await buildPurchaseOrderWorkbook(data.header, data.lines);
    const filename = purchaseOrderFilename(data.header.po_number);
    return new Response(bytes, {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${data.header.po_number}.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
        ...noStore,
      },
    });
  } catch {
    return unavailable(500);
  }
}
