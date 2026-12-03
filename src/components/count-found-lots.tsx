'use client';

import { Plus, Trash2 } from 'lucide-react';
import type { CountLocation } from '@/lib/stock-count';

export type FoundLotDraft = { lot_number: string; expiry_date: string; location_id: string; quantity: string };

export function CountFoundLots({ id, lots, locations, disabled, onChange }: {
  id: string; lots: FoundLotDraft[]; locations: CountLocation[]; disabled: boolean; onChange: (lots: FoundLotDraft[]) => void;
}) {
  const change = (index: number, field: keyof FoundLotDraft, value: string) => onChange(lots.map((lot, i) => i === index ? { ...lot, [field]: value } : lot));
  return <section className="grid gap-3 border-t border-line pt-3" aria-label="LOT ที่ตรวจพบ">
    <p className="text-sm font-semibold">ระบุ LOT ที่ตรวจพบ · รวมจำนวนให้เท่ากับยอดตรวจนับจริง</p>
    {lots.map((lot, index) => <fieldset key={index} className="grid gap-3 sm:grid-cols-2 min-w-0" disabled={disabled}>
      <legend className="text-sm muted mb-2">LOT {index + 1}</legend>
      <label className="field" htmlFor={`${id}-lot-${index}`}>LOT Number<input id={`${id}-lot-${index}`} className="input min-h-11" value={lot.lot_number} maxLength={200} autoComplete="off" onChange={e => change(index, 'lot_number', e.target.value)} /></label>
      <label className="field min-w-0" htmlFor={`${id}-expiry-${index}`}>วันหมดอายุ<input id={`${id}-expiry-${index}`} type="date" className="input min-h-11 w-full min-w-0" value={lot.expiry_date} onChange={e => change(index, 'expiry_date', e.target.value)} /></label>
      <label className="field" htmlFor={`${id}-location-${index}`}>ตำแหน่งจัดเก็บ<select id={`${id}-location-${index}`} className="input min-h-11" value={lot.location_id} onChange={e => change(index, 'location_id', e.target.value)}>
        <option value="">เลือกตำแหน่ง</option>{locations.map(l => <option key={l.id} value={l.id}>{l.code}{l.name ? ` · ${l.name}` : ''}</option>)}
      </select></label>
      <div className="flex items-end gap-2 min-w-0"><label className="field flex-1 min-w-0" htmlFor={`${id}-lot-qty-${index}`}>จำนวน LOT นี้<input id={`${id}-lot-qty-${index}`} className="input min-h-11" inputMode="decimal" value={lot.quantity} onChange={e => change(index, 'quantity', e.target.value)} /></label>
        {lots.length > 1 && <button type="button" className="button danger-outline min-h-11 min-w-11 !px-3" aria-label={`ลบ LOT ${index + 1}`} onClick={() => onChange(lots.filter((_, i) => i !== index))}><Trash2 size={18} aria-hidden /></button>}
      </div>
    </fieldset>)}
    <button type="button" className="button secondary min-h-11 w-fit" disabled={disabled || lots.length >= 500} onClick={() => onChange([...lots, { lot_number: '', expiry_date: '', location_id: '', quantity: '' }])}><Plus size={18} aria-hidden /> เพิ่ม LOT ที่พบ</button>
  </section>;
}
