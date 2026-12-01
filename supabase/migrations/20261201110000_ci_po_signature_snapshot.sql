set local search_path = '';

alter table public.ci_purchase_orders
  add column signer_name_snapshot text,
  add column signature_png_snapshot text;

-- The old app does not show the signature notice. Keep its payload valid but
-- attach the PNG only for confirmations submitted through the new dialog.
alter function ci_private.ci_save_purchase_order(jsonb) rename to save_purchase_order_impl;
revoke all on function ci_private.save_purchase_order_impl(jsonb) from public, anon, authenticated;

-- Carry explicit consent in the existing, authorized save transaction. Do not
-- use session configuration: hosted PostgreSQL may forbid custom parameters.
create or replace function ci_private.save_purchase_order_impl(p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := auth.uid(); v_id uuid; v_key uuid; v_template uuid; v_template_name text;
  v_confirm boolean := coalesce((p_data->>'confirm')::boolean,false);
  v_row public.ci_purchase_orders%rowtype; v_line jsonb; v_qty numeric; v_ids jsonb; v_existing uuid[];
  v_year integer; v_n integer; v_number text; v_start timestamptz; v_end timestamptz;
begin
  if v_actor is null then raise exception 'CI_ACCESS_DENIED' using errcode='42501'; end if;
  if p_data is null or jsonb_typeof(p_data->'lines')<>'array' or jsonb_array_length(p_data->'lines')>500
    or length(p_data::text)>200000 then raise exception 'CI_PO_LINES_INVALID'; end if;
  begin
    v_id := nullif(p_data->>'id','')::uuid;
    v_key := (p_data->>'client_key')::uuid;
    v_template := nullif(p_data->>'template_id','')::uuid;
  exception when others then raise exception 'CI_PO_INPUT_INVALID'; end;
  if v_key is null and v_id is null then raise exception 'CI_IDEMPOTENCY_KEY_REQUIRED'; end if;

  if v_id is null then
    -- A retried "create" (lost response, double click) resumes the same order.
    perform pg_advisory_xact_lock(hashtext(v_actor::text), hashtext(v_key::text));
    select * into v_row from public.ci_purchase_orders where created_by=v_actor and client_key=v_key for update;
  else
    select * into v_row from public.ci_purchase_orders where id=v_id for update;
    if not found then raise exception 'CI_PO_NOT_FOUND'; end if;
    if v_row.created_by<>v_actor then raise exception 'CI_ACCESS_DENIED' using errcode='42501'; end if;
  end if;
  if v_row.id is not null and v_row.status<>'draft' then
    -- Confirming twice returns the same order and number; nothing is rewritten.
    if v_confirm and v_row.status='ordered' then
      return jsonb_build_object('id',v_row.id,'status',v_row.status,'po_number',v_row.po_number,'already',true);
    end if;
    raise exception 'CI_PO_NOT_EDITABLE';
  end if;

  if v_template is not null then
    select name into v_template_name from public.ci_purchase_order_templates where id=v_template;
    if v_template_name is null then v_template := null; end if;
  end if;

  -- Validate every line before writing anything.
  select coalesce(jsonb_agg(x->'product_id' order by o),'[]'::jsonb) into v_ids
  from jsonb_array_elements(p_data->'lines') with ordinality as t(x,o);
  for v_line in select value from jsonb_array_elements(p_data->'lines') loop
    begin v_qty := (v_line->>'order_quantity')::numeric;
    exception when others then raise exception 'CI_PO_QUANTITY_INVALID'; end;
    if v_qty is null or v_qty<0 or v_qty<>trunc(v_qty) or v_qty>10000000 then raise exception 'CI_PO_QUANTITY_INVALID'; end if;
  end loop;
  if v_row.id is not null then
    select array_agg(product_id) into v_existing from public.ci_purchase_order_lines where purchase_order_id=v_row.id;
  end if;
  create temporary table if not exists pg_temp.ci_po_order_parsed(product_id uuid, warehouse_id smallint, ord integer) on commit drop;
  truncate pg_temp.ci_po_order_parsed;
  insert into pg_temp.ci_po_order_parsed select * from ci_private.po_parse_products(v_ids,v_confirm,null);
  if v_confirm and not exists(
    select 1 from jsonb_array_elements(p_data->'lines') x where (x->>'order_quantity')::numeric>0)
  then raise exception 'CI_PO_EMPTY'; end if;

  if v_row.id is null then
    insert into public.ci_purchase_orders(client_key,created_by,created_by_name,template_id,template_name_snapshot)
    values(v_key,v_actor,coalesce((select display_name from public.ci_user_profiles where user_id=v_actor),'—'),
      v_template,v_template_name) returning * into v_row;
  else
    update public.ci_purchase_orders set template_id=v_template,template_name_snapshot=v_template_name,updated_at=now()
    where id=v_row.id returning * into v_row;
  end if;
  delete from public.ci_purchase_order_lines where purchase_order_id=v_row.id;
  insert into public.ci_purchase_order_lines(purchase_order_id,warehouse_id,product_id,display_order,order_quantity)
  select v_row.id,p.warehouse_id,p.product_id,p.ord,(x->>'order_quantity')::numeric
  from pg_temp.ci_po_order_parsed p
  join jsonb_array_elements(p_data->'lines') x on (x->>'product_id')::uuid=p.product_id;

  if v_confirm then
    -- Numbers come from the database under a row lock: unique under concurrent confirmations.
    v_year := extract(year from (now() at time zone 'Asia/Bangkok'))::integer + 543;
    insert into ci_private.purchase_order_counters(year_be,last_number) values(v_year,1)
    on conflict (year_be) do update set last_number=ci_private.purchase_order_counters.last_number+1
    returning last_number into v_n;
    v_number := 'PO-'||v_year::text||'-'||lpad(v_n::text,4,'0');
    update public.ci_purchase_order_lines l set
      product_code_snapshot=p.product_code, product_name_snapshot=p.display_name,
      packing_snapshot=p.packing_size_raw, unit_snapshot=p.base_stock_unit,
      issued_30d_snapshot=m.issued_30d, stock_balance_snapshot=m.stock_balance, rop_snapshot=m.rop
    from public.ci_products p, public.ci_purchase_order_metrics(array(
      select product_id from pg_temp.ci_po_order_parsed)) m
    where l.purchase_order_id=v_row.id and p.id=l.product_id and m.product_id=l.product_id;
    -- Same window the metrics used: now() is fixed for the whole transaction.
    v_end := now(); v_start := now() - interval '30 days';
    update public.ci_purchase_orders set status='ordered',po_number=v_number,confirmed_by=v_actor,
      confirmed_at=now(),usage_period_start=v_start,usage_period_end=v_end,updated_at=now(),
      signature_png_snapshot=case when p_data->'use_saved_signature' = 'true'::jsonb
        then (select s.signature_png from public.ci_user_signatures s where s.user_id=v_actor)
        else null end
    where id=v_row.id returning * into v_row;
    perform ci_private.audit(null,'CONFIRM','ci_purchase_orders',v_row.id::text,v_number);
  end if;
  return jsonb_build_object('id',v_row.id,'status',v_row.status,'po_number',v_row.po_number,'already',false);
end $$;


create function ci_private.ci_save_purchase_order(p_data jsonb)
returns jsonb language plpgsql security definer
set search_path = ''
as $$
begin
  return ci_private.save_purchase_order_impl(p_data);
end $$;

revoke all on function ci_private.ci_save_purchase_order(jsonb) from public, anon;
grant execute on function ci_private.ci_save_purchase_order(jsonb) to authenticated;

create or replace function public.ci_save_purchase_order(p_data jsonb)
returns jsonb language sql set search_path = '' as $$ select ci_private.ci_save_purchase_order($1) $$;

-- The authorized save RPC already captures confirmed_by and confirmed_at atomically.
-- Capture the account name and consented PNG on that same transition.
create function ci_private.capture_po_signature_snapshot()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := auth.uid();
  v_saved_signature text;
begin
  if old.status = 'draft' and new.status = 'ordered' then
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
  elsif new.signer_name_snapshot is distinct from old.signer_name_snapshot
    or new.signature_png_snapshot is distinct from old.signature_png_snapshot
    or new.confirmed_by is distinct from old.confirmed_by
    or new.confirmed_at is distinct from old.confirmed_at then
    raise exception 'CI_PO_SNAPSHOT_IMMUTABLE';
  end if;

  return new;
end $$;

revoke all on function ci_private.capture_po_signature_snapshot() from public, anon, authenticated;

create trigger ci_po_capture_signature
before update of status, signer_name_snapshot, signature_png_snapshot, confirmed_by, confirmed_at
on public.ci_purchase_orders for each row execute function ci_private.capture_po_signature_snapshot();
