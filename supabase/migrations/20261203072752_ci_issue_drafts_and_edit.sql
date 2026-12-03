-- Account-owned issue drafts and atomic edits of unposted picking groups.
create table public.ci_issue_drafts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  client_key uuid not null,
  payload jsonb not null check (jsonb_typeof(payload)='object' and length(payload::text)<=250000),
  saved_at timestamptz not null default now()
);
alter table public.ci_issue_drafts enable row level security;
revoke all on public.ci_issue_drafts from public,anon,authenticated;
grant select,insert,update,delete on public.ci_issue_drafts to authenticated;
create policy ci_issue_draft_owner on public.ci_issue_drafts for all to authenticated
 using (user_id=(select auth.uid())) with check (user_id=(select auth.uid()));

create or replace function ci_private.ci_edit_issue_group(p_group uuid,p_expected timestamptz,p_data jsonb)
 returns uuid language plpgsql security definer set search_path='' as $$
declare
 g public.ci_issue_groups%rowtype; v_line jsonb; v_product uuid; v_lot uuid; v_location uuid;
 v_wh smallint; v_qty numeric; v_balance numeric; v_first uuid; v_reason text;
 v_purpose text:=p_data->>'purpose'; r record;
begin
 if auth.uid() is null then raise exception 'CI_ACCESS_DENIED' using errcode='42501';end if;
 select * into g from public.ci_issue_groups where id=p_group and created_by=auth.uid() for update;
 if not found then raise exception 'CI_ISSUE_GROUP_NOT_FOUND' using errcode='42501';end if;
 if g.status not in ('pending','picking') or exists(select 1 from public.ci_issue_group_transactions where group_id=p_group)
 then raise exception 'CI_ISSUE_GROUP_FINAL';end if;
 if p_expected is null or g.updated_at is distinct from p_expected then raise exception 'CI_ISSUE_EDIT_CONFLICT';end if;
 if p_data is null or jsonb_typeof(p_data->'lines') is distinct from 'array' or length(p_data::text)>100000
 then raise exception 'CI_ISSUE_GROUP_LINES_INVALID';end if;
 if jsonb_array_length(p_data->'lines') not between 1 and 100 then raise exception 'CI_ISSUE_GROUP_LINES_INVALID';end if;
 if v_purpose is null or v_purpose not in ('Routine','QC','Calibration','Verification/Validation','Repeat/Troubleshooting','Waste','Other')
 then raise exception 'CI_ISSUE_PURPOSE_INVALID';end if;
 if (select count(distinct (x.value->>'lot_id',x.value->>'location_id')) from jsonb_array_elements(p_data->'lines') x)
 <> jsonb_array_length(p_data->'lines') then raise exception 'CI_ISSUE_DUPLICATE_LOT_LOCATION';end if;
 for r in select distinct warehouse_id from public.ci_issue_group_lines where group_id=p_group loop
  perform ci_private.require_role(r.warehouse_id,array['admin','supervisor','staff']);
 end loop;
 perform ci_private.lock_products(array(select product_id from (
  select product_id from public.ci_issue_group_lines where group_id=p_group
  union select (x.value->>'product_id')::uuid from jsonb_array_elements(p_data->'lines') x
 ) all_products order by product_id));
 for v_line in select value from jsonb_array_elements(p_data->'lines') loop
  v_product:=(v_line->>'product_id')::uuid; v_lot:=(v_line->>'lot_id')::uuid;
  v_location:=(v_line->>'location_id')::uuid; v_qty:=(v_line->>'quantity')::numeric;
  v_reason:=nullif(btrim(v_line->>'override_reason'),'');
  select warehouse_id into v_wh from public.ci_products where id=v_product and active;
  if v_wh is null then raise exception 'CI_ISSUE_PRODUCT_INVALID';end if;
  perform ci_private.require_role(v_wh,array['admin','supervisor','staff']);
  if v_qty is null or v_qty<=0 or v_qty<>trunc(v_qty) or v_qty>1000000 or length(coalesce(v_reason,''))>500
  then raise exception 'CI_ISSUE_GROUP_LINE_INVALID';end if;
  select balance into v_balance from public.ci_fefo_candidates
   where warehouse_id=v_wh and product_id=v_product and lot_id=v_lot and location_id=v_location;
  if v_balance is null or v_balance<v_qty then raise exception 'CI_ISSUE_STOCK_CHANGED';end if;
  select lot_id into v_first from public.ci_fefo_candidates
   where warehouse_id=v_wh and product_id=v_product order by expiry_date,lot_number,lot_id limit 1;
  if v_first is distinct from v_lot and v_reason is null then raise exception 'CI_FEFO_OVERRIDE_REASON_REQUIRED';end if;
 end loop;
 delete from public.ci_issue_group_lines l where group_id=p_group and not exists (
  select 1 from jsonb_array_elements(p_data->'lines') x
  where (x.value->>'lot_id')::uuid=l.lot_id and (x.value->>'location_id')::uuid=l.location_id
 );
 for v_line in select value from jsonb_array_elements(p_data->'lines') loop
  v_product:=(v_line->>'product_id')::uuid; v_lot:=(v_line->>'lot_id')::uuid;
  v_location:=(v_line->>'location_id')::uuid; v_qty:=(v_line->>'quantity')::numeric;
  v_reason:=nullif(btrim(v_line->>'override_reason'),'');
  select warehouse_id into v_wh from public.ci_products where id=v_product;
  update public.ci_issue_group_lines set
   picked=case when quantity=v_qty and product_id=v_product then picked else false end,
   quantity=v_qty,override_reason=v_reason
   where group_id=p_group and lot_id=v_lot and location_id=v_location and product_id=v_product;
  if not found then
   insert into public.ci_issue_group_lines(group_id,warehouse_id,product_id,lot_id,location_id,quantity,override_reason)
   values(p_group,v_wh,v_product,v_lot,v_location,v_qty,v_reason);
  end if;
 end loop;
 update public.ci_issue_groups set purpose=v_purpose,
  status=case when exists(select 1 from public.ci_issue_group_lines where group_id=p_group and picked) then 'picking' else 'pending' end,
  updated_at=clock_timestamp() where id=p_group;
 return p_group;
end $$;
revoke all on function ci_private.ci_edit_issue_group(uuid,timestamptz,jsonb) from public,anon,authenticated;
create or replace function public.ci_edit_issue_group(p_group uuid,p_expected timestamptz,p_data jsonb)
 returns uuid language sql security definer set search_path='' as $$
 select ci_private.ci_edit_issue_group($1,$2,$3)
$$;
revoke all on function public.ci_edit_issue_group(uuid,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.ci_edit_issue_group(uuid,timestamptz,jsonb) to authenticated;
