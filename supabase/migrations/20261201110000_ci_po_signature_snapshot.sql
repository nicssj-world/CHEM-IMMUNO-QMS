set local search_path = '';

alter table public.ci_purchase_orders
  add column signer_name_snapshot text,
  add column signature_png_snapshot text;

-- The old app does not show the signature notice. Keep its payload valid but
-- attach the PNG only for confirmations submitted through the new dialog.
alter function ci_private.ci_save_purchase_order(jsonb) rename to save_purchase_order_impl;
revoke all on function ci_private.save_purchase_order_impl(jsonb) from public, anon, authenticated;

create function ci_private.ci_save_purchase_order(p_data jsonb)
returns jsonb language plpgsql security definer
set search_path = ''
set ci.po_use_saved_signature = 'off'
as $$
begin
  if p_data->'use_saved_signature' = 'true'::jsonb then
    perform set_config('ci.po_use_saved_signature', 'on', true);
  end if;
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
begin
  if old.status = 'draft' and new.status = 'ordered' then
    if v_actor is null or new.confirmed_by is distinct from v_actor or new.confirmed_at is null then
      raise exception 'CI_ACCESS_DENIED' using errcode = '42501';
    end if;

    select p.display_name, s.signature_png
      into new.signer_name_snapshot, new.signature_png_snapshot
      from public.ci_user_profiles p
      left join public.ci_user_signatures s on s.user_id = p.user_id
        and current_setting('ci.po_use_saved_signature', true) = 'on'
      where p.user_id = v_actor and p.active;
    if not found then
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
