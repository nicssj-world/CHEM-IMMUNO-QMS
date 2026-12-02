-- Private delivery-note Excel attachments for acknowledged purchase orders.
-- No stock or PO document changes. All-line scope prevents partial-warehouse disclosure.
create function ci_private.po_delivery_access(p_id text,p_upload boolean)
returns boolean language sql stable security definer set search_path='' as $$
  select auth.uid() is not null and exists (
    select 1 from public.ci_purchase_orders o
    join public.ci_user_profiles p on p.user_id=auth.uid() and p.active
    where o.id=case when p_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_id::uuid else null end
      and o.acknowledged_at is not null and o.status in ('ordered','cancelled')
      and exists(select 1 from public.ci_purchase_order_lines l where l.purchase_order_id=o.id)
      and not exists(select 1 from public.ci_purchase_order_lines l where l.purchase_order_id=o.id and ci_private.can_read(l.warehouse_id) is not true)
      and (p_upload is false or (p_upload is true and o.status='ordered'
        and o.acknowledged_by=auth.uid() and p.can_confirm_purchase_orders))
  )
$$;
create function public.ci_po_delivery_access(p_id uuid,p_upload boolean)
returns boolean language sql stable set search_path='' as $$
  select ci_private.po_delivery_access(p_id::text,p_upload)
$$;
revoke all on function ci_private.po_delivery_access(text,boolean),public.ci_po_delivery_access(uuid,boolean) from public,anon,authenticated;
grant execute on function ci_private.po_delivery_access(text,boolean),public.ci_po_delivery_access(uuid,boolean) to authenticated;

-- Plain PostgreSQL unit integration fixtures have no Supabase Storage schema.
-- Hosted and local Supabase have both tables; install the private bucket there.
do $storage$
begin
  if to_regclass('storage.buckets') is null and to_regclass('storage.objects') is null then return; end if;
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then raise exception 'CI_STORAGE_SCHEMA_INCOMPLETE'; end if;
  insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
  values('ci-po-delivery-excel','ci-po-delivery-excel',false,4194304,
    array['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/vnd.ms-excel'])
  on conflict(id) do nothing;
  if not exists(select 1 from storage.buckets where id='ci-po-delivery-excel' and public is false
    and file_size_limit=4194304 and allowed_mime_types @> array['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/vnd.ms-excel']
    and cardinality(allowed_mime_types)=2) then raise exception 'CI_PO_DELIVERY_BUCKET_MISMATCH'; end if;
  create policy ci_po_delivery_read on storage.objects for select to authenticated
    using (bucket_id='ci-po-delivery-excel'
      and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}_[A-Za-z0-9_-]{1,200}$'
      and ci_private.po_delivery_access(split_part(name,'/',1),false));
  create policy ci_po_delivery_insert on storage.objects for insert to authenticated
    with check (bucket_id='ci-po-delivery-excel'
      and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}_[A-Za-z0-9_-]{1,200}$'
      and ci_private.po_delivery_access(split_part(name,'/',1),true));
  -- Deliberately no update/delete policy: files are separate delivery evidence, not overwritten.
end $storage$;
