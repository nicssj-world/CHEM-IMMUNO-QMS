-- Link the existing immutable private Storage object to a receiving draft / Invoice.
-- No new stock writing path: the existing receiving finalization RPC remains authoritative.
create table ci_private.po_delivery_receipts(
  po_id uuid not null references public.ci_purchase_orders(id),
  file_key text not null check(file_key ~ '^[0-9a-f-]{36}_[A-Za-z0-9_-]{1,200}$'),
  vendor_id uuid not null references public.ci_vendors(id),
  invoice_number text not null,
  invoice_date date not null,
  draft_id uuid references public.ci_receive_wizard_drafts(id),
  invoice_id uuid references public.ci_invoices(id),
  primary key(po_id,file_key),
  check ((draft_id is null) <> (invoice_id is null))
);
create index ci_po_delivery_receipt_bill on ci_private.po_delivery_receipts(vendor_id,lower(btrim(invoice_number)));
create index ci_po_delivery_receipt_draft on ci_private.po_delivery_receipts(draft_id);
alter table ci_private.po_delivery_receipts enable row level security;
revoke all on ci_private.po_delivery_receipts from public,anon,authenticated;

create function ci_private.po_can_receive(p_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select ci_private.po_delivery_access(p_id::text,false)
    and exists(select 1 from public.ci_purchase_orders where id=p_id and status='ordered')
    and not exists(select 1 from public.ci_purchase_order_lines l where l.purchase_order_id=p_id
      and not ci_private.has_role(l.warehouse_id,array['admin','supervisor','staff']))
$$;

-- A linked bill cannot change identity or be received against a cancelled PO.
-- Check every product against the PO warehouse scope, including when saved via legacy RPC.
create function ci_private.guard_po_delivery_draft()
returns trigger language plpgsql security definer set search_path='' as $$
declare r ci_private.po_delivery_receipts%rowtype; v_status text; v_number text;
begin
  select * into r from ci_private.po_delivery_receipts where draft_id=old.id limit 1;
  if not found then return new; end if;
  if new.vendor_id is distinct from old.vendor_id or new.invoice_number is distinct from old.invoice_number
    or new.invoice_date is distinct from old.invoice_date or new.po_number is distinct from old.po_number then
    raise exception 'CI_PO_DELIVERY_HEADER_LOCKED';
  end if;
  if new.status='submitted' and old.status='draft' then
    select status,po_number into v_status,v_number from public.ci_purchase_orders where id=r.po_id for update;
    if v_status<>'ordered' or not ci_private.po_can_receive(r.po_id) or new.po_number is distinct from v_number then
      raise exception 'CI_PO_DELIVERY_NOT_RECEIVABLE';
    end if;
  end if;
  if exists(select 1 from jsonb_array_elements(new.lines) l
    where not exists(select 1 from public.ci_products p join public.ci_purchase_order_lines ol
      on ol.warehouse_id=p.warehouse_id and ol.purchase_order_id=r.po_id
      where p.id=(l->>'productId')::uuid and ci_private.has_role(p.warehouse_id,array['admin','supervisor','staff']))) then
    raise exception 'CI_ACCESS_DENIED' using errcode='42501';
  end if;
  return new;
end $$;
create trigger ci_po_delivery_draft_guard before update on public.ci_receive_wizard_drafts
for each row execute function ci_private.guard_po_delivery_draft();

create function ci_private.po_claim_delivery(p_po uuid,p_key text,p_vendor uuid,p_number text,p_date date,p_lines jsonb,p_assessment jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_actor uuid; v_po text; v_draft public.ci_receive_wizard_drafts%rowtype;
  v_invoice public.ci_invoices%rowtype; r ci_private.po_delivery_receipts%rowtype;
  v_exists boolean; v_id uuid; v_invoice_id uuid; v_existing boolean:=false;
begin
  v_actor:=ci_private.ci_receive_draft_require_actor();
  perform ci_private.ci_receive_draft_header_check(p_vendor,p_number,p_date,null);
  -- Lock in the same order as finalization (bill before PO) to avoid deadlocks.
  perform pg_advisory_xact_lock(hashtext(p_vendor::text),hashtext(lower(btrim(p_number))));
  select po_number into v_po from public.ci_purchase_orders where id=p_po for update;
  if not found or not ci_private.po_can_receive(p_po) then raise exception 'CI_ACCESS_DENIED' using errcode='42501'; end if;
  if p_key is null or p_key !~ '^[0-9a-f-]{36}_[A-Za-z0-9_-]{1,200}$' or to_regclass('storage.objects') is null then
    raise exception 'CI_PO_DELIVERY_FILE_NOT_FOUND';
  end if;
  execute 'select exists(select 1 from storage.objects where bucket_id=$1 and name=$2)' into v_exists
    using 'ci-po-delivery-excel',p_po::text||'/'||p_key;
  if not v_exists then raise exception 'CI_PO_DELIVERY_FILE_NOT_FOUND'; end if;
  perform ci_private.ci_receive_draft_header_check(p_vendor,p_number,p_date,v_po);
  if p_lines is null or jsonb_typeof(p_lines)<>'array' or jsonb_array_length(p_lines) not between 1 and 250
    or length(p_lines::text)>300000 then raise exception 'CI_RECEIVE_DRAFT_INVALID'; end if;
  if exists(select 1 from jsonb_array_elements(p_lines) l where not exists(
    select 1 from public.ci_products p join public.ci_purchase_order_lines ol on ol.warehouse_id=p.warehouse_id and ol.purchase_order_id=p_po
    where p.id=(l->>'productId')::uuid and p.active and ci_private.has_role(p.warehouse_id,array['admin','supervisor','staff']))) then
    raise exception 'CI_ACCESS_DENIED' using errcode='42501';
  end if;
  select * into r from ci_private.po_delivery_receipts where po_id=p_po and file_key=p_key;
  if found then
    if r.vendor_id<>p_vendor or lower(btrim(r.invoice_number))<>lower(btrim(p_number)) or r.invoice_date<>p_date then
      raise exception 'CI_PO_DELIVERY_BILL_CONFLICT';
    end if;
  else
    select * into r from ci_private.po_delivery_receipts
    where vendor_id=p_vendor and lower(btrim(invoice_number))=lower(btrim(p_number)) limit 1;
    if found and (r.po_id<>p_po or r.invoice_date<>p_date) then raise exception 'CI_PO_DELIVERY_BILL_CONFLICT'; end if;
  end if;
  if r.po_id is not null then
    v_existing:=true; v_id:=r.draft_id; v_invoice_id:=r.invoice_id;
  else
    select * into v_invoice from public.ci_invoices where vendor_id=p_vendor
      and lower(btrim(invoice_number))=lower(btrim(p_number)) and status<>'cancelled' limit 1;
    if found then
      if v_invoice.po_number is distinct from v_po or v_invoice.invoice_date<>p_date
        or exists(select 1 from public.ci_invoice_lines l where l.invoice_id=v_invoice.id and
          (not ci_private.has_role(l.warehouse_id,array['admin','supervisor','staff']) or not exists(
            select 1 from public.ci_purchase_order_lines ol where ol.purchase_order_id=p_po and ol.warehouse_id=l.warehouse_id))) then
        raise exception 'CI_PO_DELIVERY_BILL_CONFLICT';
      end if;
      v_invoice_id:=v_invoice.id; v_existing:=true;
    else
      -- Existing manual drafts are not automatically adopted: their contents
      -- may differ from this bill and could be concurrently edited.
      if exists(select 1 from public.ci_receive_wizard_drafts where vendor_id=p_vendor
        and lower(btrim(invoice_number))=lower(btrim(p_number)) and status='draft') then
        raise exception 'CI_PO_DELIVERY_MANUAL_DRAFT';
      end if;
      insert into public.ci_receive_wizard_drafts(created_by,vendor_id,invoice_number,invoice_date,po_number)
        values(v_actor,p_vendor,btrim(p_number),p_date,v_po) returning id into v_id;
      perform ci_private.ci_save_receive_draft(v_id,jsonb_build_object('vendorId',p_vendor,'invoiceNumber',btrim(p_number),'invoiceDate',p_date,'poNumber',v_po),p_lines,p_assessment,2::smallint);
    end if;
  end if;
  if v_id is not null then
    select * into v_draft from public.ci_receive_wizard_drafts where id=v_id;
    if v_draft.status='submitted' then v_invoice_id:=v_draft.invoice_id;
    elsif v_draft.created_by<>v_actor then raise exception 'CI_PO_DELIVERY_DRAFT_BUSY'; end if;
  end if;
  -- Duplicate upload of the same bill links to the same draft/Invoice, never overwrites lines.
  insert into ci_private.po_delivery_receipts(po_id,file_key,vendor_id,invoice_number,invoice_date,draft_id,invoice_id)
    values(p_po,p_key,p_vendor,btrim(p_number),p_date,v_id,case when v_id is null then v_invoice_id else null end)
    on conflict(po_id,file_key) do nothing;
  return jsonb_build_object('id',coalesce(v_invoice_id,v_id),'existingInvoice',v_invoice_id is not null,'existingDraft',v_existing and v_invoice_id is null);
end $$;

-- Read current file status from Storage and the linked draft/Invoice, never from a manually set flag.
create function ci_private.po_delivery_queue(p_id uuid,p_invoice uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  if auth.uid() is null or to_regclass('storage.objects') is null then return '[]'::jsonb; end if;
  execute $q$
    select coalesce(jsonb_agg(row_data order by row_data->>'uploadedAt' desc nulls last,row_data->>'key'),'[]'::jsonb)
    from (select jsonb_build_object(
      'orderId',o.id,'poNumber',o.po_number,'key',split_part(s.name,'/',2),
      'uploadedAt',to_jsonb(s)->>'created_at','uploaderName',o.acknowledged_by_name,
      'canReceive',ci_private.po_can_receive(o.id),
      'status',case when i.id is not null then 'received' when d.id is not null then 'draft'
        when o.status='cancelled' then 'cancelled' else 'pending' end,
      'invoiceId',i.id,'invoiceNumber',i.invoice_number,'invoiceStatus',i.status,
      'draftId',case when d.created_by=auth.uid() and d.status='draft' then d.id else null end,
      'draftOwner',case when d.status='draft' then p.display_name else null end,
      'vendorId',r.vendor_id,
      'outstanding',case when i.id is not null then exists(select 1 from public.ci_invoice_line_progress ip
        where ip.invoice_id=i.id and ip.remaining_quantity>0) else false end
    ) row_data
    from storage.objects s
    join public.ci_purchase_orders o on o.id::text=split_part(s.name,'/',1)
    left join ci_private.po_delivery_receipts r on r.po_id=o.id and r.file_key=split_part(s.name,'/',2)
    left join public.ci_receive_wizard_drafts d on d.id=r.draft_id
    left join public.ci_invoices i on i.id=coalesce(r.invoice_id,d.invoice_id)
    left join public.ci_user_profiles p on p.user_id=d.created_by
    where s.bucket_id='ci-po-delivery-excel'
      and s.name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}_[A-Za-z0-9_-]{1,200}$'
      and ci_private.po_delivery_access(o.id::text,false)
      and ($1 is null or o.id=$1)
      and ($2 is null or i.id=$2)
      and ($1 is not null or $2 is not null or ci_private.po_can_receive(o.id))
      and (i.id is null or not exists(select 1 from public.ci_invoice_lines il where il.invoice_id=i.id and not ci_private.can_read(il.warehouse_id)))
    ) rows
  $q$ into result using p_id,p_invoice;
  return result;
end $$;

-- Net received quantities for linked invoices only. Deduplicate repeated file uploads.
create function ci_private.po_received_quantities(p_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select case when not ci_private.po_delivery_access(p_id::text,false) then '[]'::jsonb else
    coalesce((select jsonb_agg(jsonb_build_object('productId',x.product_id,'received',x.received)) from (
      select l.product_id,sum(l.received_quantity) received
      from public.ci_invoice_line_progress l
      join public.ci_invoices i on i.id=l.invoice_id and i.status<>'cancelled'
      where l.invoice_id in (select coalesce(r.invoice_id,d.invoice_id) from ci_private.po_delivery_receipts r
        left join public.ci_receive_wizard_drafts d on d.id=r.draft_id where r.po_id=p_id)
        and exists(select 1 from public.ci_purchase_order_lines ol where ol.purchase_order_id=p_id and ol.product_id=l.product_id)
        and ci_private.can_read(l.warehouse_id)
      group by l.product_id) x),'[]'::jsonb) end
$$;

create function public.ci_po_claim_delivery(p_po uuid,p_key text,p_vendor uuid,p_number text,p_date date,p_lines jsonb,p_assessment jsonb)
returns jsonb language sql set search_path='' as $$ select ci_private.po_claim_delivery($1,$2,$3,$4,$5,$6,$7) $$;
create function public.ci_po_delivery_queue(p_id uuid default null,p_invoice uuid default null)
returns jsonb language sql stable set search_path='' as $$ select ci_private.po_delivery_queue($1,$2) $$;
create function public.ci_po_received_quantities(p_id uuid)
returns jsonb language sql stable set search_path='' as $$ select ci_private.po_received_quantities($1) $$;
revoke all on function ci_private.po_can_receive(uuid),ci_private.guard_po_delivery_draft(),
 ci_private.po_claim_delivery(uuid,text,uuid,text,date,jsonb,jsonb),ci_private.po_delivery_queue(uuid,uuid),ci_private.po_received_quantities(uuid),
 public.ci_po_claim_delivery(uuid,text,uuid,text,date,jsonb,jsonb),public.ci_po_delivery_queue(uuid,uuid),public.ci_po_received_quantities(uuid)
 from public,anon,authenticated;
grant execute on function ci_private.po_claim_delivery(uuid,text,uuid,text,date,jsonb,jsonb),ci_private.po_delivery_queue(uuid,uuid),ci_private.po_received_quantities(uuid),
 public.ci_po_claim_delivery(uuid,text,uuid,text,date,jsonb,jsonb),public.ci_po_delivery_queue(uuid,uuid),public.ci_po_received_quantities(uuid) to authenticated;

-- Only the owner can ask whether their receiving draft has a locked delivery source.
create function ci_private.po_delivery_draft_locked(p_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select auth.uid() is not null and exists(select 1 from ci_private.po_delivery_receipts r
    join public.ci_receive_wizard_drafts d on d.id=r.draft_id
    where d.id=p_id and d.created_by=auth.uid())
$$;
create function public.ci_po_delivery_draft_locked(p_id uuid)
returns boolean language sql stable set search_path='' as $$ select ci_private.po_delivery_draft_locked($1) $$;
revoke all on function ci_private.po_delivery_draft_locked(uuid),public.ci_po_delivery_draft_locked(uuid) from public,anon,authenticated;
grant execute on function ci_private.po_delivery_draft_locked(uuid),public.ci_po_delivery_draft_locked(uuid) to authenticated;
