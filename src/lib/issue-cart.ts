export type IssueCartLine={
 product_id:string;product_code:string;product_name:string;
 lot_id:string;lot_number:string;location_id:string;location_code:string;
 expiry_date:string;quantity:number;balance:number;warehouse_id:number;override_reason:string;
};
export function mergeIssueLine(lines:IssueCartLine[], item:IssueCartLine):IssueCartLine[] {
 if (!Number.isSafeInteger(item.quantity)||item.quantity<1) throw new Error('จำนวนต้องเป็นจำนวนเต็มบวก');
 const idx=lines.findIndex(x=>x.lot_id===item.lot_id&&x.location_id===item.location_id);
 const total=item.quantity+(idx<0?0:lines[idx].quantity);
 if (total>item.balance) throw new Error('จำนวนรวมเกินยอดคงเหลือของ LOT และตำแหน่งนี้');
 if (idx<0) return [...lines,item];
 return lines.map((line,i)=>i===idx?{...line,quantity:total,override_reason:item.override_reason||line.override_reason}:line);
}
export function matchesPickingQuery(x:{product_name:string;product_code:string;lot_number:string},query:string) {
 const q=query.trim().toLocaleLowerCase();
 return !q||[x.product_name,x.product_code,x.lot_number].some(s=>s.toLocaleLowerCase().includes(q));
}

export type IssueValidationCandidate = Pick<IssueCartLine,'product_id'|'lot_id'|'lot_number'|'location_id'|'expiry_date'|'balance'> & {selectable?:boolean};
export function canSelectIssueCandidate(candidate:IssueValidationCandidate,today:string) {
 return candidate.selectable!==false && Number(candidate.balance)>0 && candidate.expiry_date>=today;
}
export function firstIssueFefoLot<T extends IssueValidationCandidate>(candidates:readonly T[],today:string):T|undefined {
 return candidates.filter(x=>canSelectIssueCandidate(x,today))
  .sort((a,b)=>a.expiry_date.localeCompare(b.expiry_date)||a.lot_number.localeCompare(b.lot_number)||a.lot_id.localeCompare(b.lot_id))[0];
}
export function validateIssueCart(lines:readonly IssueCartLine[],candidates:readonly IssueValidationCandidate[],today:string) {
 const byProduct=new Map<string,IssueValidationCandidate[]>();
 for(const c of candidates){const rows=byProduct.get(c.product_id)??[];rows.push(c);byProduct.set(c.product_id,rows);}
 const first=new Map([...byProduct].map(([id,rows])=>[id,firstIssueFefoLot(rows,today)]));
 const seen=new Set<string>();
 return lines.map(line=>{
  const candidate=byProduct.get(line.product_id)?.find(x=>x.lot_id===line.lot_id&&x.location_id===line.location_id);
  const earliest=first.get(line.product_id);
  const key=line.lot_id+':'+line.location_id;
  const duplicate=seen.has(key);seen.add(key);
  const balance=candidate?Number(candidate.balance):null;
  const needsReason=Boolean(candidate&&earliest&&earliest.lot_id!==line.lot_id&&canSelectIssueCandidate(candidate,today));
  const reason=(line.override_reason??'').trim();
  let error='';
  if(duplicate)error='พบ LOT และตำแหน่งซ้ำ กรุณารวมเป็นรายการเดียว';
  else if(!candidate)error='ไม่พบยอดคงเหลือของ LOT และตำแหน่งนี้แล้ว กรุณาเลือกใหม่';
  else if(candidate.expiry_date<today)error='LOT หมดอายุ ไม่สามารถเบิกได้';
  else if(balance===null||balance<=0)error='LOT นี้ไม่มียอดคงเหลือ';
  else if(candidate.selectable===false)error='LOT นี้ไม่พร้อมเบิก กรุณาเลือก LOT อื่น';
  else if(!Number.isSafeInteger(line.quantity)||line.quantity<1||line.quantity>1000000)error='กรุณากรอกจำนวนเต็มบวกไม่เกิน 1,000,000';
  else if(line.quantity>balance)error='จำนวนเบิกเกินยอดคงเหลือ '+(line.quantity-balance).toLocaleString('th-TH')+' ชิ้น';
  else if(needsReason&&!reason)error='กรุณาระบุเหตุผลที่ไม่ใช้ LOT ตาม FEFO (แนะนำ LOT '+earliest?.lot_number+')';
  else if(reason.length>500)error='เหตุผลต้องไม่เกิน 500 ตัวอักษร';
  return {line,balance,needsReason,error};
 });
}

export type IssueDraft = { lines:IssueCartLine[]; purpose:string; clientKey:string; savedAt:string };
export type IssueEdit = { id:string; updatedAt:string; lines:IssueCartLine[]; purpose:string };
export function latestIssueDraft(local:IssueDraft|null,remote:IssueDraft|null):IssueDraft|null {
 if(!local)return remote;
 if(!remote)return local;
 return Date.parse(local.savedAt)>Date.parse(remote.savedAt)?local:remote;
}
