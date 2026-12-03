-- Allow the acknowledging representative OR an Admin of every PO warehouse
-- to attach delivery notes after acknowledgement. Existing read rules remain.
create or replace function ci_private.po_delivery_access(p_id text,p_upload boolean)
returns boolean language sql stable security definer set search_path='' as $$
  select auth.uid() is not null and exists (
    select 1 from public.ci_purchase_orders o
    join public.ci_user_profiles p on p.user_id=auth.uid() and p.active
    where o.id=case when p_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_id::uuid else null end
      and o.acknowledged_at is not null and o.status in ('ordered','cancelled')
      and exists(select 1 from public.ci_purchase_order_lines l where l.purchase_order_id=o.id)
      and not exists(select 1 from public.ci_purchase_order_lines l where l.purchase_order_id=o.id and ci_private.can_read(l.warehouse_id) is not true)
      and (p_upload is false or (p_upload is true and o.status='ordered'
        and ((o.acknowledged_by=auth.uid() and p.can_confirm_purchase_orders)
          or not exists(select 1 from public.ci_purchase_order_lines l where l.purchase_order_id=o.id
            and not ci_private.has_role(l.warehouse_id,array['admin'])))))
  )
$$;

-- Storage sets owner_id from the authenticated JWT. Enforce ownership at INSERT
-- so the actual uploader is shown, without relying on user-supplied metadata.
do $storage$
begin
  if to_regclass('storage.objects') is null then return; end if;
  drop policy ci_po_delivery_insert on storage.objects;
  create policy ci_po_delivery_insert on storage.objects for insert to authenticated
    with check (bucket_id='ci-po-delivery-excel'
      and owner_id=(select auth.uid()::text)
      and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}_[A-Za-z0-9_-]{1,200}$'
      and ci_private.po_delivery_access(split_part(name,'/',1),true));
end $storage$;

-- Use actual object ownership rather than the PO acknowledging representative.
-- Ownerless legacy objects are not falsely attributed to anybody.
create or replace function ci_private.po_delivery_queue(p_id uuid,p_invoice uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  if auth.uid() is null or to_regclass('storage.objects') is null then return '[]'::jsonb; end if;
  execute $q$
    select coalesce(jsonb_agg(row_data order by row_data->>'uploadedAt' desc nulls last,row_data->>'key'),'[]'::jsonb)
    from (select jsonb_build_object(
      'orderId',o.id,'poNumber',o.po_number,'key',split_part(s.name,'/',2),
      'uploadedAt',to_jsonb(s)->>'created_at','uploaderName',uploader.display_name,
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
    left join public.ci_user_profiles uploader on uploader.user_id::text=s.owner_id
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
