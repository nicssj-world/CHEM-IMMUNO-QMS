-- Only the creator may revise a numbered PO before seller acknowledgement.
-- Preserve its number and original order date. Explicitly re-sign the edited contents.
alter table public.ci_purchase_orders add column order_revision integer not null default 0 check (order_revision>=0);

create or replace function ci_private.capture_po_signature_snapshot()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := auth.uid();
  v_saved_signature text;
begin
  if (old.status = 'draft' and new.status = 'ordered' and new.order_revision=old.order_revision)
     or (old.status='ordered' and new.status='ordered' and old.acknowledged_at is null
         and new.acknowledged_at is null and new.order_revision=old.order_revision+1
         and old.created_by=v_actor and new.confirmed_at is not distinct from old.confirmed_at
         and new.po_number is not distinct from old.po_number) then
    if v_actor is null or new.confirmed_by is distinct from v_actor or new.confirmed_at is null then
      raise exception 'CI_ACCESS_DENIED' using errcode = '42501';
    end if;

    select p.display_name, s.signature_png
      into new.signer_name_snapshot, v_saved_signature
      from public.ci_user_profiles p
      left join public.ci_user_signatures s on s.user_id = p.user_id
      where p.user_id = v_actor and p.active;
    if not found then
      raise exception 'CI_ACCESS_DENIED' using errcode = '42501';
    end if;
    -- The save implementation chooses the actor's PNG only on explicit JSON true.
    -- Reject any other non-null image, including a concurrent signature change.
    if new.signature_png_snapshot is not null and new.signature_png_snapshot is distinct from v_saved_signature then
      raise exception 'CI_ACCESS_DENIED' using errcode = '42501';
    end if;
  elsif new.order_revision is distinct from old.order_revision
    or new.signer_name_snapshot is distinct from old.signer_name_snapshot
    or new.signature_png_snapshot is distinct from old.signature_png_snapshot
    or new.confirmed_by is distinct from old.confirmed_by
    or new.confirmed_at is distinct from old.confirmed_at then
    raise exception 'CI_PO_SNAPSHOT_IMMUTABLE';
  end if;

  return new;
end $$;

drop trigger ci_po_capture_signature on public.ci_purchase_orders;
create trigger ci_po_capture_signature before update of status, signer_name_snapshot, signature_png_snapshot, confirmed_by, confirmed_at, order_revision
on public.ci_purchase_orders for each row execute function ci_private.capture_po_signature_snapshot();

create function ci_private.ci_revise_purchase_order(p_data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_actor uuid := auth.uid(); v_id uuid; v_revision integer; v_wh smallint;
  v_row public.ci_purchase_orders%rowtype; v_line jsonb; v_qty numeric; v_ids jsonb;
  v_start timestamptz; v_end timestamptz;
begin
  if v_actor is null then raise exception 'CI_ACCESS_DENIED' using errcode='42501'; end if;
  if p_data is null or jsonb_typeof(p_data->'lines') is distinct from 'array'
    or jsonb_array_length(p_data->'lines')>500 or length(p_data::text)>200000 then
    raise exception 'CI_PO_LINES_INVALID'; end if;
  begin
    v_id := (p_data->>'id')::uuid;
    v_revision := (p_data->>'expected_revision')::integer;
  exception when others then raise exception 'CI_PO_INPUT_INVALID'; end;
  if v_id is null or v_revision is null or v_revision<0 then raise exception 'CI_PO_INPUT_INVALID'; end if;
  select * into v_row from public.ci_purchase_orders where id=v_id for update;
  if not found or v_row.created_by is distinct from v_actor then
    raise exception 'CI_ACCESS_DENIED' using errcode='42501'; end if;
  if v_row.status<>'ordered' or v_row.acknowledged_at is not null then raise exception 'CI_PO_NOT_EDITABLE'; end if;
  if v_row.order_revision<>v_revision then raise exception 'CI_PO_REVISION_CHANGED'; end if;
  for v_wh in select distinct warehouse_id from public.ci_purchase_order_lines where purchase_order_id=v_id loop
    perform ci_private.require_role(v_wh,array['admin','supervisor','staff']);
  end loop;
  select coalesce(jsonb_agg(x->'product_id' order by o),'[]'::jsonb) into v_ids
    from jsonb_array_elements(p_data->'lines') with ordinality as t(x,o);
  for v_line in select value from jsonb_array_elements(p_data->'lines') loop
    begin v_qty := (v_line->>'order_quantity')::numeric;
    exception when others then raise exception 'CI_PO_QUANTITY_INVALID'; end;
    if v_qty is null or v_qty<0 or v_qty<>trunc(v_qty) or v_qty>10000000 then raise exception 'CI_PO_QUANTITY_INVALID'; end if;
  end loop;
  if not exists(select 1 from jsonb_array_elements(p_data->'lines') x where (x->>'order_quantity')::numeric>0) then
    raise exception 'CI_PO_EMPTY'; end if;
  -- Validate all products, duplicates and warehouse roles before replacing lines.
  perform * from ci_private.po_parse_products(v_ids,true,null);
  delete from public.ci_purchase_order_lines where purchase_order_id=v_id;
  insert into public.ci_purchase_order_lines(purchase_order_id,warehouse_id,product_id,display_order,order_quantity)
    select v_id,p.warehouse_id,p.product_id,p.ord,(x->>'order_quantity')::numeric
    from ci_private.po_parse_products(v_ids,true,null) p
    join jsonb_array_elements(p_data->'lines') x on (x->>'product_id')::uuid=p.product_id;
  update public.ci_purchase_order_lines l set
    product_code_snapshot=p.product_code, product_name_snapshot=p.display_name,
    packing_snapshot=p.packing_size_raw, unit_snapshot=p.base_stock_unit,
    issued_30d_snapshot=m.issued_30d, stock_balance_snapshot=m.stock_balance, rop_snapshot=m.rop
    from public.ci_products p, public.ci_purchase_order_metrics(array(
      select product_id from public.ci_purchase_order_lines where purchase_order_id=v_id)) m
    where l.purchase_order_id=v_id and p.id=l.product_id and m.product_id=l.product_id;
  v_end:=now(); v_start:=now()-interval '30 days';
  update public.ci_purchase_orders set
    order_revision=order_revision+1, updated_at=clock_timestamp(),
    usage_period_start=v_start,usage_period_end=v_end,confirmed_by=v_actor,
    signature_png_snapshot=case when p_data->'use_saved_signature'='true'::jsonb
      then (select signature_png from public.ci_user_signatures where user_id=v_actor) else null end
    where id=v_id returning * into v_row;
  perform ci_private.audit(null,'CONFIRM','ci_purchase_orders',v_id::text,v_row.po_number||' revision '||v_row.order_revision::text);
  return jsonb_build_object('id',v_id,'status',v_row.status,'po_number',v_row.po_number,'already',false,'order_revision',v_row.order_revision);
end $$;
create function public.ci_revise_purchase_order(p_data jsonb)
returns jsonb language sql set search_path='' as $$ select ci_private.ci_revise_purchase_order($1) $$;
revoke all on function ci_private.ci_revise_purchase_order(jsonb),public.ci_revise_purchase_order(jsonb) from public,anon,authenticated;
grant execute on function ci_private.ci_revise_purchase_order(jsonb),public.ci_revise_purchase_order(jsonb) to authenticated;

-- Revision check is under the same row lock as the seller confirmation.
create function ci_private.ci_confirm_purchase_order_as_seller(p_id uuid, p_use_saved_signature boolean, p_expected_revision integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_row public.ci_purchase_orders%rowtype; v_name text;
begin
  if auth.uid() is null then raise exception 'CI_ACCESS_DENIED' using errcode='42501'; end if;
  select display_name into v_name from public.ci_user_profiles
    where user_id=auth.uid() and active and can_confirm_purchase_orders for share;
  if not found or not ci_private.po_seller_may_access(p_id) then
    raise exception 'CI_ACCESS_DENIED' using errcode='42501';
  end if;
  select * into v_row from public.ci_purchase_orders where id=p_id for update;
  if not found or not ci_private.po_seller_may_access(p_id) then
    raise exception 'CI_ACCESS_DENIED' using errcode='42501';
  end if;
  if v_row.status<>'ordered' then raise exception 'CI_PO_SELLER_NOT_ORDERED'; end if;
  -- Retried requests and concurrent confirmations preserve the first actor and timestamp.
  if v_row.acknowledged_at is null then
    if p_expected_revision is distinct from v_row.order_revision
      and not (p_expected_revision is null and v_row.order_revision=0) then
      raise exception 'CI_PO_REVISION_CHANGED';
    end if;
    update public.ci_purchase_orders
    set acknowledged_at=clock_timestamp(), acknowledged_by=auth.uid(), acknowledged_by_name=v_name,
        acknowledged_signature_png_snapshot=case when p_use_saved_signature is true then
          (select s.signature_png from public.ci_user_signatures s where s.user_id=auth.uid()) else null end
    where id=p_id returning * into v_row;
    perform ci_private.audit(null,'SELLER_CONFIRM','ci_purchase_orders',p_id::text,v_row.po_number);
  end if;
  return jsonb_build_object('acknowledged_at',v_row.acknowledged_at,
    'acknowledged_by',v_row.acknowledged_by,'acknowledged_by_name',v_row.acknowledged_by_name,
    'acknowledged_signature_png_snapshot',v_row.acknowledged_signature_png_snapshot);
end $$;

create or replace function ci_private.ci_confirm_purchase_order_as_seller(p_id uuid,p_use_saved_signature boolean)
returns jsonb language sql security definer set search_path='' as $$
  select ci_private.ci_confirm_purchase_order_as_seller($1,$2,null)
$$;
create function public.ci_confirm_purchase_order_as_seller_revision(p_id uuid,p_expected_revision integer)
returns jsonb language sql set search_path='' as $$
  select ci_private.ci_confirm_purchase_order_as_seller($1,true,$2)
$$;
revoke all on function ci_private.ci_confirm_purchase_order_as_seller(uuid,boolean,integer),
  public.ci_confirm_purchase_order_as_seller_revision(uuid,integer) from public,anon,authenticated;
grant execute on function ci_private.ci_confirm_purchase_order_as_seller(uuid,boolean,integer),
  public.ci_confirm_purchase_order_as_seller_revision(uuid,integer) to authenticated;
