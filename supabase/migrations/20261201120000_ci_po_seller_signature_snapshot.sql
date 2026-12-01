-- Seller acknowledgement signature: immutable evidence, no retroactive signing.
alter table public.ci_purchase_orders
  add column acknowledged_signature_png_snapshot text,
  add constraint ci_po_ack_signature_requires_confirmation check (
    acknowledged_signature_png_snapshot is null or acknowledged_at is not null);

create function ci_private.ci_confirm_purchase_order_as_seller(p_id uuid, p_use_saved_signature boolean)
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

-- Keep the old app/RPC compatible, but do not silently attach a PNG before
-- the confirming user has seen the new UI notice.
create or replace function ci_private.ci_confirm_purchase_order_as_seller(p_id uuid)
returns jsonb language sql security definer set search_path = '' as $$
  select ci_private.ci_confirm_purchase_order_as_seller($1,false)
$$;

create function public.ci_confirm_purchase_order_as_seller_signed(p_id uuid)
returns jsonb language sql set search_path = '' as $$
  select ci_private.ci_confirm_purchase_order_as_seller($1,true)
$$;

revoke all on function ci_private.ci_confirm_purchase_order_as_seller(uuid,boolean),
  public.ci_confirm_purchase_order_as_seller_signed(uuid) from public,anon,authenticated;
grant execute on function ci_private.ci_confirm_purchase_order_as_seller(uuid,boolean),
  public.ci_confirm_purchase_order_as_seller_signed(uuid) to authenticated;

create function ci_private.guard_po_seller_signature_snapshot()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_actor uuid := auth.uid(); v_signature text; v_name text;
begin
  if old.acknowledged_at is not null then
    if new.acknowledged_at is distinct from old.acknowledged_at
      or new.acknowledged_by is distinct from old.acknowledged_by
      or new.acknowledged_by_name is distinct from old.acknowledged_by_name
      or new.acknowledged_signature_png_snapshot is distinct from old.acknowledged_signature_png_snapshot
    then raise exception 'CI_PO_SELLER_SNAPSHOT_IMMUTABLE'; end if;
  elsif new.acknowledged_at is not null then
    if v_actor is null or new.acknowledged_by is distinct from v_actor
      or not ci_private.po_seller_may_access(old.id) then
      raise exception 'CI_ACCESS_DENIED' using errcode='42501';
    end if;
    select p.display_name,s.signature_png into v_name,v_signature
    from public.ci_user_profiles p left join public.ci_user_signatures s on s.user_id=p.user_id
    where p.user_id=v_actor and p.active and p.can_confirm_purchase_orders;
    if not found or new.acknowledged_by_name is distinct from v_name
      or (new.acknowledged_signature_png_snapshot is not null
          and new.acknowledged_signature_png_snapshot is distinct from v_signature) then
      raise exception 'CI_ACCESS_DENIED' using errcode='42501';
    end if;
  end if;
  return new;
end $$;
revoke all on function ci_private.guard_po_seller_signature_snapshot() from public,anon,authenticated;
create trigger ci_po_guard_seller_signature
before update of acknowledged_at, acknowledged_by, acknowledged_by_name, acknowledged_signature_png_snapshot
on public.ci_purchase_orders for each row execute function ci_private.guard_po_seller_signature_snapshot();
