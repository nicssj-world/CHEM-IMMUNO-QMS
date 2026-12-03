-- Product-level count evidence for active products without stock. Existing LOT/location
-- constraints and historical rounds are unchanged. No inventory rows are backfilled.
create table public.ci_stock_count_product_checks (
  id uuid primary key default gen_random_uuid(),
  count_id uuid not null,
  warehouse_id smallint not null,
  product_id uuid not null,
  location_scope uuid[],
  snapshot_quantity numeric(18,3) not null default 0 check(snapshot_quantity>=0),
  snapshot_movement_count bigint not null check(snapshot_movement_count>=0),
  snapshot_lots jsonb not null default '[]' check(jsonb_typeof(snapshot_lots)='array'),
  physical_quantity numeric(18,3) check(physical_quantity>=0),
  found_lots jsonb not null default '[]' check(jsonb_typeof(found_lots)='array'),
  counted_at timestamptz,
  counted_by uuid references auth.users(id),
  needs_recount boolean not null default false,
  unique(count_id,product_id),
  foreign key(count_id,warehouse_id) references public.ci_stock_counts(id,warehouse_id) on delete cascade,
  foreign key(product_id,warehouse_id) references public.ci_products(id,warehouse_id),
  check((counted_at is null)=(physical_quantity is null))
);
alter table public.ci_stock_count_product_checks enable row level security;
create policy ci_stock_count_product_checks_read on public.ci_stock_count_product_checks
  for select to authenticated using(ci_private.can_read(warehouse_id));
revoke all on public.ci_stock_count_product_checks from public,anon,authenticated;
grant select on public.ci_stock_count_product_checks to authenticated;

create or replace view public.ci_stock_count_progress with(security_invoker=true) as
select count_id,warehouse_id,count(*)::integer total_lines,
  count(*) filter(where counted_at is not null)::integer counted_lines,
  count(*) filter(where counted_at is not null and (physical_quantity<>snapshot_quantity or allocation_changed))::integer variance_lines,
  count(*) filter(where needs_recount)::integer recount_lines
from (
  select count_id,warehouse_id,counted_at,physical_quantity,snapshot_quantity,needs_recount,false allocation_changed from public.ci_stock_count_lines
  union all
  select count_id,warehouse_id,counted_at,physical_quantity,snapshot_quantity,needs_recount,
    (select coalesce(jsonb_object_agg(btrim(x->>'lot_number')||':'||(x->>'location_id'),(x->>'quantity')::numeric),'{}') from jsonb_array_elements(found_lots) x)
      <> (select coalesce(jsonb_object_agg(btrim(x->>'lot_number')||':'||(x->>'location_id'),(x->>'quantity')::numeric),'{}') from jsonb_array_elements(snapshot_lots) x)
  from public.ci_stock_count_product_checks
) evidence group by count_id,warehouse_id;

-- Validate the entire found-LOT list before storing anything. LOT rows are created only
-- during finalization. An existing LOT must have exactly the supplied expiry date.
create function ci_private.validate_count_found_lots(p_check public.ci_stock_count_product_checks,p_quantity numeric,p_lots jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare r record; v_expiry date; v_sum numeric;
begin
  if p_quantity is null or p_quantity<0 or p_quantity>100000000 or p_quantity<>round(p_quantity,3)
    or p_quantity::text in ('NaN','Infinity','-Infinity')
    or p_lots is null or jsonb_typeof(p_lots)<>'array' or jsonb_array_length(p_lots)>500
  then raise exception 'CI_COUNT_FOUND_LOTS_INVALID'; end if;
  begin
    select coalesce(sum(quantity),0) into v_sum
      from jsonb_to_recordset(p_lots) as x(lot_number text,expiry_date date,location_id uuid,quantity numeric);
    if v_sum<>p_quantity or (p_quantity=0 and jsonb_array_length(p_lots)>0)
      or exists(select 1 from jsonb_to_recordset(p_lots) as x(lot_number text,expiry_date date,location_id uuid,quantity numeric)
        where nullif(btrim(lot_number),'') is null or length(btrim(lot_number))>200 or expiry_date is null
          or location_id is null or quantity is null or quantity<=0 or quantity>100000000 or quantity<>round(quantity,3)
          or quantity::text in ('NaN','Infinity','-Infinity'))
      or exists(select 1 from jsonb_to_recordset(p_lots) as x(lot_number text,location_id uuid)
        group by btrim(lot_number),location_id having count(*)>1)
      or exists(select 1 from jsonb_to_recordset(p_lots) as x(lot_number text,expiry_date date)
        group by btrim(lot_number) having count(distinct expiry_date)>1)
    then raise exception 'CI_COUNT_FOUND_LOTS_INVALID'; end if;
    for r in select * from jsonb_to_recordset(p_lots) as x(lot_number text,expiry_date date,location_id uuid,quantity numeric) loop
      if (p_check.location_scope is not null and not(r.location_id=any(p_check.location_scope)))
        or not ci_private.location_available_for_warehouse(p_check.warehouse_id,r.location_id,true)
      then raise exception 'CI_COUNT_FOUND_LOTS_INVALID'; end if;
      select expiry_date into v_expiry from public.ci_stock_lots
        where warehouse_id=p_check.warehouse_id and product_id=p_check.product_id and lot_number=btrim(r.lot_number);
      if found and v_expiry<>r.expiry_date then raise exception 'CI_LOT_EXPIRY_CONFLICT'; end if;
    end loop;
  exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow or numeric_value_out_of_range then
    raise exception 'CI_COUNT_FOUND_LOTS_INVALID';
  end;
end $$;
revoke all on function ci_private.validate_count_found_lots(public.ci_stock_count_product_checks,numeric,jsonb) from public,anon,authenticated;

create function ci_private.ci_set_stock_count_product_check(p_count_id uuid,p_check_id uuid,p_counted boolean,p_quantity numeric,p_lots jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c public.ci_stock_counts%rowtype; p public.ci_stock_count_product_checks%rowtype;
begin
  if auth.uid() is null then raise exception 'CI_ACCESS_DENIED' using errcode='42501'; end if;
  select * into c from public.ci_stock_counts where id=p_count_id for share;
  if not found then raise exception 'CI_COUNT_NOT_FOUND'; end if;
  perform ci_private.require_role(c.warehouse_id,array['admin','supervisor','staff']);
  if c.status<>'draft' then raise exception 'CI_COUNT_NOT_EDITABLE'; end if;
  select * into p from public.ci_stock_count_product_checks where id=p_check_id and count_id=p_count_id for update;
  if not found or p_counted is null then raise exception 'CI_COUNT_LINE_NOT_FOUND'; end if;
  if p_counted then
    perform ci_private.lock_products(array[p.product_id]);
    perform ci_private.validate_count_found_lots(p,p_quantity,p_lots);
    update public.ci_stock_count_product_checks set physical_quantity=p_quantity,found_lots=p_lots,
      counted_at=now(),counted_by=auth.uid(),needs_recount=false where id=p.id;
  else
    update public.ci_stock_count_product_checks set physical_quantity=null,counted_at=null,counted_by=null where id=p.id;
  end if;
  perform ci_private.audit(c.warehouse_id,case when p_counted then 'ENTER_PHYSICAL' else 'CLEAR_PHYSICAL' end,
    'ci_stock_count_product_checks',p.id::text);
  return jsonb_build_object('counted',p_counted,'physical_quantity',case when p_counted then p_quantity else null end);
end $$;
create function public.ci_set_stock_count_product_check(p_count_id uuid,p_check_id uuid,p_counted boolean,p_quantity numeric,p_lots jsonb)
returns jsonb language sql set search_path='' as $$select ci_private.ci_set_stock_count_product_check($1,$2,$3,$4,$5)$$;
revoke all on function ci_private.ci_set_stock_count_product_check(uuid,uuid,boolean,numeric,jsonb) from public,anon;
revoke all on function public.ci_set_stock_count_product_check(uuid,uuid,boolean,numeric,jsonb) from public,anon;
grant execute on function ci_private.ci_set_stock_count_product_check(uuid,uuid,boolean,numeric,jsonb),
  public.ci_set_stock_count_product_check(uuid,uuid,boolean,numeric,jsonb) to authenticated;

create or replace function ci_private.ci_create_stock_count_round(p_data jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := auth.uid();
  v_key uuid;
  v_hash text;
  v_note text := nullif(btrim(coalesce(p_data->>'note','')),'');
  v_type text := coalesce(p_data->>'scope_type','all');
  v_allow_parallel boolean := coalesce((p_data->>'allow_parallel')::boolean,false);
  v_whs smallint[];
  v_wh smallint;
  v_locations uuid[];
  v_products uuid[];
  v_lines jsonb;
  v_count uuid;
  v_zero uuid[];
  v_che uuid;
  v_imm uuid;
  v_batch uuid;
  v_existing public.ci_unified_stock_counts%rowtype;
  v_scope jsonb := '{}'::jsonb;
begin
  if v_actor is null then raise exception 'CI_ACCESS_DENIED' using errcode='42501'; end if;
  if p_data is null or length(p_data::text) > 100000 then raise exception 'CI_COUNT_SCOPE_INVALID'; end if;
  begin
    v_key := (p_data->>'client_key')::uuid;
  exception when others then raise exception 'CI_IDEMPOTENCY_KEY_REQUIRED';
  end;
  if v_key is null then raise exception 'CI_IDEMPOTENCY_KEY_REQUIRED'; end if;
  if length(coalesce(v_note,'')) > 1000 then raise exception 'CI_COUNT_NOTE_TOO_LONG'; end if;
  if v_type not in ('all','locations','group','products') then raise exception 'CI_COUNT_SCOPE_INVALID'; end if;
  -- allow_parallel only expresses intent; it is not part of the request identity.
  v_hash := md5((p_data - 'allow_parallel')::text);

  -- Double click / network retry with the same key returns the same round.
  perform pg_advisory_xact_lock(hashtext(v_actor::text), hashtext(v_key::text));
  select * into v_existing from public.ci_unified_stock_counts
  where created_by=v_actor and client_key=v_key;
  if found then
    if v_existing.request_hash is distinct from v_hash then raise exception 'CI_IDEMPOTENCY_PAYLOAD_CONFLICT'; end if;
    return v_existing.id;
  end if;

  if v_type='group' then
    begin v_wh := (p_data->'scope'->>'warehouse_id')::smallint;
    exception when others then raise exception 'CI_COUNT_SCOPE_INVALID'; end;
    if v_wh is null or v_wh not in (1,2) then raise exception 'CI_COUNT_SCOPE_INVALID'; end if;
    perform ci_private.require_role(v_wh,array['admin','supervisor','staff']);
    v_whs := array[v_wh];
    v_scope := jsonb_build_object('warehouse_id',v_wh);
  else
    select array_agg(id order by id) into v_whs from public.ci_warehouses
    where id in (1,2) and ci_private.has_role(id,array['admin','supervisor','staff']);
    if v_whs is null then raise exception 'CI_ACCESS_DENIED' using errcode='42501'; end if;
  end if;

  if v_type='locations' then
    begin
      select array_agg(distinct x::uuid) into v_locations
      from jsonb_array_elements_text(coalesce(p_data->'scope'->'location_ids','[]'::jsonb)) x;
    exception when others then raise exception 'CI_COUNT_SCOPE_INVALID'; end;
    if v_locations is null or cardinality(v_locations) > 500
      or exists(select 1 from unnest(v_locations) x where not exists(select 1 from public.ci_locations l where l.id=x))
    then raise exception 'CI_COUNT_SCOPE_INVALID'; end if;
    v_scope := jsonb_build_object('location_ids',to_jsonb(v_locations));
    -- A refrigerator includes the shelves inside it (hierarchy depth is at most two).
    select array_agg(distinct id) into v_locations from public.ci_locations
    where id = any(v_locations) or parent_location_id = any(v_locations);
  elsif v_type='products' then
    begin
      select array_agg(distinct x::uuid) into v_products
      from jsonb_array_elements_text(coalesce(p_data->'scope'->'product_ids','[]'::jsonb)) x;
    exception when others then raise exception 'CI_COUNT_SCOPE_INVALID'; end;
    if v_products is null or cardinality(v_products) > 2000 then raise exception 'CI_COUNT_SCOPE_INVALID'; end if;
    -- Every chosen product must exist and belong to a group the actor may count.
    if exists(select 1 from unnest(v_products) x
              where not exists(select 1 from public.ci_products p where p.id=x and p.warehouse_id = any(v_whs)))
    then raise exception 'CI_COUNT_SCOPE_INVALID'; end if;
    select array_agg(distinct warehouse_id order by warehouse_id) into v_whs
    from public.ci_products where id = any(v_products);
    v_scope := jsonb_build_object('product_ids',to_jsonb(v_products));
  end if;

  -- Starting another round while one is still open must be a deliberate choice.
  -- Serialize overlapping creation requests (including different keys/scopes).
  foreach v_wh in array v_whs loop
    perform pg_advisory_xact_lock(hashtext('ci-stock-count-round'),v_wh::integer);
  end loop;
  if not v_allow_parallel and exists(
    select 1 from public.ci_unified_stock_counts b
    join public.ci_stock_counts c on c.id in (b.che_count_id,b.imm_count_id)
    where c.status='draft' and c.warehouse_id = any(v_whs)
  ) then raise exception 'CI_COUNT_OPEN_ROUND_EXISTS'; end if;

  -- Serialize against every stock writer, using the same product lock order as receiving.
  perform ci_private.lock_products(array(select id from public.ci_products where warehouse_id=any(v_whs)
    and (v_products is null or id=any(v_products)) order by id));
  foreach v_wh in array v_whs loop
    select jsonb_agg(jsonb_build_object('lot_id',b.lot_id,'location_id',b.location_id)
      order by b.lot_id,b.location_id) into v_lines
    from public.ci_stock_balances b
    where b.warehouse_id=v_wh and b.balance>0
      and (v_locations is null or b.location_id=any(v_locations))
      and (v_products is null or b.product_id=any(v_products));
    select array_agg(p.id order by p.id) into v_zero from public.ci_products p
    where p.warehouse_id=v_wh and p.active
      and (v_products is null or p.id=any(v_products))
      and not exists(select 1 from public.ci_stock_balances b where b.product_id=p.id and b.warehouse_id=v_wh and b.balance>0)
      and (v_locations is null or (p.default_location_id=any(v_locations)
        and ci_private.location_available_for_warehouse(v_wh,p.default_location_id,true)));
    if v_lines is not null or v_zero is not null then
      if v_lines is not null then
        v_count:=ci_private.ci_create_stock_count(jsonb_build_object('warehouse_id',v_wh,'note',coalesce(v_note,''),'lines',v_lines));
      else
        insert into public.ci_stock_counts(warehouse_id,created_by,note) values(v_wh,v_actor,v_note) returning id into v_count;
        perform ci_private.audit(v_wh,'SNAPSHOT','ci_stock_counts',v_count::text);
      end if;
      insert into public.ci_stock_count_product_checks(count_id,warehouse_id,product_id,location_scope,snapshot_movement_count)
        select v_count,v_wh,p.id,v_locations,(select count(*) from public.ci_stock_movement_lines m
          join public.ci_stock_lots lot on lot.id=m.lot_id
          where lot.product_id=p.id and m.warehouse_id=v_wh and (v_locations is null or m.location_id=any(v_locations)))
        from public.ci_products p where p.id=any(v_zero);
      if v_wh=1 then v_che:=v_count; else v_imm:=v_count; end if;
    end if;
  end loop;
  if v_che is null and v_imm is null then raise exception 'CI_COUNT_NO_STOCK'; end if;

  insert into public.ci_unified_stock_counts(che_count_id,imm_count_id,created_by,note,scope_type,scope,client_key,request_hash)
  values(v_che,v_imm,v_actor,v_note,v_type,v_scope,v_key,v_hash) returning id into v_batch;
  return v_batch;
end $$;


create or replace function ci_private.ci_finalize_stock_count_round(p_round_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r record; v_member record; v_line record; v_check public.ci_stock_count_product_checks%rowtype; v_found record; v_delta record;
  v_locked integer; v_counted integer; v_total integer;
  v_balance numeric; v_n bigint; v_conflicts integer := 0; v_adjusted integer := 0; v_tx uuid;
begin
  if auth.uid() is null then raise exception 'CI_ACCESS_DENIED' using errcode='42501'; end if;
  select * into r from ci_private.count_round_members(p_round_id);
  select count(*) into v_locked from (
    select id from public.ci_stock_counts where id = any(r.o_members) order by id for update) locked;
  if v_locked<>cardinality(r.o_members) then raise exception 'CI_COUNT_NOT_FOUND'; end if;
  for v_member in select * from public.ci_stock_counts where id = any(r.o_members) order by id loop
    perform ci_private.require_role(v_member.warehouse_id,array['admin','supervisor']);
  end loop;
  -- Approving twice is a no-op, never a second adjustment.
  if not exists(select 1 from public.ci_stock_counts where id = any(r.o_members) and status<>'approved') then
    return jsonb_build_object('status','approved','already',true);
  end if;
  if exists(select 1 from public.ci_stock_counts where id = any(r.o_members) and status<>'draft') then
    raise exception 'CI_COUNT_NOT_EDITABLE';
  end if;
  select count(*) filter (where counted_at is not null), count(*) into v_counted, v_total
  from (select counted_at from public.ci_stock_count_lines where count_id=any(r.o_members)
        union all select counted_at from public.ci_stock_count_product_checks where count_id=any(r.o_members)) evidence;
  if v_counted=0 then raise exception 'CI_COUNT_NOTHING_COUNTED'; end if;

  perform ci_private.lock_products(array(
    select distinct l.product_id from public.ci_stock_count_lines cl
    join public.ci_stock_lots l on l.id=cl.lot_id
    where cl.count_id = any(r.o_members) and cl.counted_at is not null
    union select product_id from public.ci_stock_count_product_checks where count_id=any(r.o_members) and counted_at is not null));

  -- Only counted lines matter. A counted line whose stock moved after it was snapshotted is
  -- reopened against the current balance so nobody overwrites newer stock with an old count.
  for v_line in select * from public.ci_stock_count_lines
    where count_id = any(r.o_members) and counted_at is not null order by count_id,lot_id,location_id loop
    select coalesce(sum(quantity_delta),0),count(*) into v_balance,v_n
    from public.ci_stock_movement_lines where lot_id=v_line.lot_id and location_id=v_line.location_id;
    if v_n<>v_line.snapshot_movement_count or v_balance<>v_line.snapshot_quantity then
      update public.ci_stock_count_lines
        set snapshot_quantity=greatest(v_balance,0),snapshot_movement_count=v_n,
            physical_quantity=null,counted_at=null,counted_by=null,needs_recount=true
        where id=v_line.id;
      v_conflicts := v_conflicts+1;
    end if;
  end loop;
  -- Product-wide evidence also detects receipts of LOTs that did not exist at snapshot time.
  for v_check in select * from public.ci_stock_count_product_checks where count_id=any(r.o_members)
    and counted_at is not null order by count_id,product_id loop
    select coalesce(sum(m.quantity_delta),0),count(*) into v_balance,v_n from public.ci_stock_movement_lines m
      join public.ci_stock_lots lot on lot.id=m.lot_id
      where lot.product_id=v_check.product_id and m.warehouse_id=v_check.warehouse_id
        and (v_check.location_scope is null or m.location_id=any(v_check.location_scope));
    if v_n<>v_check.snapshot_movement_count or v_balance<>v_check.snapshot_quantity then
      update public.ci_stock_count_product_checks set snapshot_quantity=greatest(v_balance,0),snapshot_movement_count=v_n,
        snapshot_lots=coalesce((select jsonb_agg(jsonb_build_object('lot_number',b.lot_number,'expiry_date',b.expiry_date,
          'location_id',b.location_id,'quantity',b.balance) order by b.lot_number,b.location_id)
          from public.ci_stock_balances b where b.product_id=v_check.product_id and b.warehouse_id=v_check.warehouse_id and b.balance>0
            and (v_check.location_scope is null or b.location_id=any(v_check.location_scope))),'[]'::jsonb),
        physical_quantity=null,counted_at=null,counted_by=null,needs_recount=true where id=v_check.id;
      v_conflicts:=v_conflicts+1;
    end if;
  end loop;
  if v_conflicts>0 then
    for v_member in select * from public.ci_stock_counts where id = any(r.o_members) order by id loop
      perform ci_private.audit(v_member.warehouse_id,'RECOUNT_REQUIRED','ci_stock_counts',v_member.id::text,
        'Stock moved after counting; lines reopened');
    end loop;
    return jsonb_build_object('status','recount','recount_lines',v_conflicts);
  end if;

  for v_member in select * from public.ci_stock_counts where id = any(r.o_members) order by id loop
    v_tx := null;
    if exists(select 1 from public.ci_stock_count_lines where count_id=v_member.id
              and counted_at is not null and physical_quantity<>snapshot_quantity) then
      insert into public.ci_stock_transactions(warehouse_id,kind,idempotency_key,request_hash,actor_id,reason)
      values(v_member.warehouse_id,'adjustment','count:'||v_member.id::text,
        md5('count-round:'||v_member.id::text),auth.uid(),'ตรวจนับคลังน้ำยา') returning id into v_tx;
      for v_line in select * from public.ci_stock_count_lines where count_id=v_member.id
        and counted_at is not null and physical_quantity<>snapshot_quantity order by lot_id,location_id loop
        perform ci_private.add_movement(v_tx,v_member.warehouse_id,v_line.lot_id,v_line.location_id,
          v_line.physical_quantity-v_line.snapshot_quantity);
        v_adjusted := v_adjusted+1;
      end loop;
    end if;
    for v_check in select * from public.ci_stock_count_product_checks where count_id=v_member.id and counted_at is not null order by product_id loop
      perform ci_private.validate_count_found_lots(v_check,v_check.physical_quantity,v_check.found_lots);
      -- Resolve real identities only, protected by the same product lock as concurrent receipts.
      for v_found in select * from jsonb_to_recordset(v_check.found_lots)
        as x(lot_number text,expiry_date date,location_id uuid,quantity numeric) loop
        insert into public.ci_stock_lots(warehouse_id,product_id,lot_number,expiry_date)
          values(v_check.warehouse_id,v_check.product_id,btrim(v_found.lot_number),v_found.expiry_date)
          on conflict(warehouse_id,product_id,lot_number) do nothing;
      end loop;
      -- Recounted products may now have stock: reconcile each LOT/location, including
      -- current positive balances absent from the physical finding (counted as zero).
      for v_delta in
        with desired as (
          select l.id lot_id,x.location_id,x.quantity from jsonb_to_recordset(v_check.found_lots)
            as x(lot_number text,location_id uuid,quantity numeric)
          join public.ci_stock_lots l on l.product_id=v_check.product_id and l.warehouse_id=v_check.warehouse_id
            and l.lot_number=btrim(x.lot_number)
        ), current_stock as (
          select b.lot_id,b.location_id,b.balance from public.ci_stock_balances b
          where b.product_id=v_check.product_id and b.warehouse_id=v_check.warehouse_id and b.balance<>0
            and (v_check.location_scope is null or b.location_id=any(v_check.location_scope))
        )
        select coalesce(d.lot_id,b.lot_id) lot_id,coalesce(d.location_id,b.location_id) location_id,
          coalesce(d.quantity,0)-coalesce(b.balance,0) delta
        from desired d full join current_stock b using(lot_id,location_id)
        where coalesce(d.quantity,0)<>coalesce(b.balance,0)
        order by 1,2
      loop
        if v_tx is null then
          insert into public.ci_stock_transactions(warehouse_id,kind,idempotency_key,request_hash,actor_id,reason)
          values(v_member.warehouse_id,'adjustment','count:'||v_member.id::text,
            md5('count-round:'||v_member.id::text),auth.uid(),'ตรวจนับคลังน้ำยา') returning id into v_tx;
        end if;
        perform ci_private.add_movement(v_tx,v_member.warehouse_id,v_delta.lot_id,v_delta.location_id,v_delta.delta);
        v_adjusted:=v_adjusted+1;
      end loop;
    end loop;
    update public.ci_stock_counts set status='approved',approved_by=auth.uid(),approved_at=now() where id=v_member.id;
    perform ci_private.audit(v_member.warehouse_id,'APPROVE','ci_stock_counts',v_member.id::text,
      case when v_counted<v_total then 'Partial count' else 'Complete count' end);
  end loop;
  return jsonb_build_object('status','approved','already',false,'counted_lines',v_counted,
    'total_lines',v_total,'adjusted_lines',v_adjusted,'partial',v_counted<v_total);
end $$;



-- Legacy creation gets the same product coverage. Legacy approval endpoints explicitly
-- refuse product-check rounds, preventing a caller from skipping the new evidence.
create or replace function ci_private.ci_create_unified_stock_count(p_note text)
returns uuid language plpgsql security definer set search_path='' as $$
begin
  perform ci_private.require_role(1::smallint,array['admin','supervisor','staff']);
  perform ci_private.require_role(2::smallint,array['admin','supervisor','staff']);
  return ci_private.ci_create_stock_count_round(jsonb_build_object('client_key',gen_random_uuid(),'note',p_note,'scope_type','all','allow_parallel',true));
end $$;
alter function ci_private.ci_approve_stock_count(uuid,text) rename to approve_stock_count_without_product_checks;
revoke all on function ci_private.approve_stock_count_without_product_checks(uuid,text) from public,anon,authenticated;
create function ci_private.ci_approve_stock_count(p_count_id uuid,p_reason text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_wh smallint;
begin
  select warehouse_id into v_wh from public.ci_stock_counts where id=p_count_id;
  perform ci_private.require_role(v_wh,array['admin','supervisor']);
  if exists(select 1 from public.ci_stock_count_product_checks c where c.count_id=p_count_id
    or exists(select 1 from public.ci_unified_stock_counts b where p_count_id in(b.che_count_id,b.imm_count_id)
      and c.count_id in(b.che_count_id,b.imm_count_id))) then
    raise exception 'CI_COUNT_USE_ROUND';
  end if;
  return ci_private.approve_stock_count_without_product_checks(p_count_id,p_reason);
end $$;
revoke all on function ci_private.ci_approve_stock_count(uuid,text) from public,anon;
grant execute on function ci_private.ci_approve_stock_count(uuid,text) to authenticated;
-- Rebind the existing invoker wrapper after renaming its old target.
create or replace function public.ci_approve_stock_count(p_count_id uuid,p_reason text)
returns jsonb language sql set search_path='' as $$select ci_private.ci_approve_stock_count($1,$2)$$;
alter function ci_private.ci_approve_unified_stock_count(uuid,text) rename to approve_unified_without_product_checks;
revoke all on function ci_private.approve_unified_without_product_checks(uuid,text) from public,anon,authenticated;
create function ci_private.ci_approve_unified_stock_count(p_batch_id uuid,p_reason text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_wh smallint;
begin
  for v_wh in select c.warehouse_id from public.ci_stock_counts c join public.ci_unified_stock_counts b
    on c.id in(b.che_count_id,b.imm_count_id) where b.id=p_batch_id loop
    perform ci_private.require_role(v_wh,array['admin','supervisor']);
  end loop;
  if exists(select 1 from public.ci_stock_count_product_checks c join public.ci_unified_stock_counts b
    on c.count_id in(b.che_count_id,b.imm_count_id) where b.id=p_batch_id) then raise exception 'CI_COUNT_USE_ROUND'; end if;
  return ci_private.approve_unified_without_product_checks(p_batch_id,p_reason);
end $$;
revoke all on function ci_private.ci_approve_unified_stock_count(uuid,text) from public,anon;
grant execute on function ci_private.ci_approve_unified_stock_count(uuid,text) to authenticated;
create or replace function public.ci_approve_unified_stock_count(p_batch_id uuid,p_reason text)
returns jsonb language sql set search_path='' as $$select ci_private.ci_approve_unified_stock_count($1,$2)$$;

-- Only eligible identities for readable warehouses; the internal mapping table
-- itself remains private, with no new direct table grants.
create function ci_private.ci_stock_count_locations()
returns table(location_id uuid,warehouse_id smallint)
language sql stable security definer set search_path='' as $$
  select m.location_id,m.warehouse_id from public.ci_location_warehouses m
  join public.ci_locations l on l.id=m.location_id
  where l.active and ci_private.can_read(m.warehouse_id)
$$;
create function public.ci_stock_count_locations()
returns table(location_id uuid,warehouse_id smallint)
language sql stable set search_path='' as $$select * from ci_private.ci_stock_count_locations()$$;
revoke all on function ci_private.ci_stock_count_locations(),public.ci_stock_count_locations() from public,anon;
grant execute on function ci_private.ci_stock_count_locations(),public.ci_stock_count_locations() to authenticated;
