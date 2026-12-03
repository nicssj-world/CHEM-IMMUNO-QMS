'use client';
import { Minus, Plus } from 'lucide-react';

export function IssueQuantityStepper({id,value,onChange,max,disabled=false,invalid=false,label='จำนวนเบิก'}:{
 id?:string;value:number|string;onChange:(value:string)=>void;max?:number;disabled?:boolean;invalid?:boolean;label?:string;
}){
 const n=Number(value);
 const limit=Math.min(1000000,Math.floor(max??1000000));
 const decrement=()=>onChange(String(Math.max(1,Number.isFinite(n)?Math.floor(n)-1:1)));
 const increment=()=>onChange(String(Math.min(limit,Math.max(1,Number.isFinite(n)?Math.floor(n)+1:1))));
 return <div className="flex items-center gap-1 min-w-0">
  <button type="button" aria-label={'ลด'+label} className="button secondary !p-0 min-h-11 w-10 shrink-0"
   disabled={disabled||!Number.isFinite(n)||n<=1} onClick={decrement}><Minus size={16} aria-hidden/></button>
  <input id={id} aria-label={label} aria-invalid={invalid||undefined} type="number" inputMode="numeric" min={1} step={1}
   max={limit} disabled={disabled} value={value} onChange={e=>onChange(e.target.value)}
   className="input min-w-0 w-16 min-h-11 px-1 text-base text-center tabular-nums"/>
  <button type="button" aria-label={'เพิ่ม'+label} className="button secondary !p-0 min-h-11 w-10 shrink-0"
   disabled={disabled||limit<1||n>=limit} onClick={increment}><Plus size={16} aria-hidden/></button>
 </div>;
}
