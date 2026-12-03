import { PoSubnav } from '@/components/po-subnav';

export default function PurchaseOrdersLayout({ children }: { children: React.ReactNode }) {
  return <div className="po-layout grid min-w-0 gap-5">
    <div className="print-hide grid gap-3">
      <h1 className="page-title">ใบสั่งซื้อ</h1>
      <PoSubnav />
    </div>
    {children}
  </div>;
}
