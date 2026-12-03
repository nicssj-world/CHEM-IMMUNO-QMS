-- Durable per-recipient inbox; private WebSocket topics carry invalidation signals
-- only. No access/refresh token is exposed to browser JS and no polling is needed.
create table ci_private.notification_topics(
  user_id uuid primary key references auth.users(id) on delete cascade,
  topic text not null unique default ('ci-notify:'||gen_random_uuid()::text||gen_random_uuid()::text)
);
create table ci_private.notifications(
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check(kind='po_delivery_uploaded'),
  po_id uuid not null references public.ci_purchase_orders(id),
  file_key text not null,
  actor_name text,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  unique(recipient_id,kind,po_id,file_key)
);
create index ci_notifications_recipient_date on ci_private.notifications(recipient_id,created_at desc,id desc);
create index ci_notifications_unread on ci_private.notifications(recipient_id) where read_at is null;
alter table ci_private.notification_topics enable row level security;
alter table ci_private.notifications enable row level security;
revoke all on ci_private.notification_topics,ci_private.notifications from public,anon,authenticated;

-- Current permissions are checked again on every inbox read / mark-read.
create function ci_private.notification_can_read(p_po uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select ci_private.po_delivery_access(p_po::text,false)
    and not exists(select 1 from public.ci_purchase_order_lines l where l.purchase_order_id=p_po
      and not ci_private.has_role(l.warehouse_id,array['admin','supervisor','staff']))
$$;

-- The high-entropy topic is a capability for EMPTY wake signals, not for data.
-- No listing of topics, no anonymous inbox RPC, and no broadcast INSERT policy.
create function ci_private.notification_topic_allowed(p_topic text)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from ci_private.notification_topics t
    join public.ci_user_profiles p on p.user_id=t.user_id and p.active
    where t.topic=p_topic and exists(select 1 from public.ci_user_access a
      where a.user_id=t.user_id and a.active and a.role in ('admin','supervisor','staff')))
$$;
create function ci_private.notification_wake(p_user uuid)
returns void language plpgsql security definer set search_path='' as $$
declare v_topic text;
begin
  select topic into v_topic from ci_private.notification_topics where user_id=p_user;
  if v_topic is not null and to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null then
    -- Only a generic signal; never a PO, filename, recipient, or session token.
    execute 'select realtime.send($1,$2,$3,true)' using '{}'::jsonb,'changed',v_topic;
  end if;
end $$;

-- Called only by a committed Storage object insert. One unique inbox entry per
-- file and eligible receiver, excluding the actual uploader.
create function ci_private.notify_po_delivery_upload()
returns trigger language plpgsql security definer set search_path='' as $$
declare v_po uuid; v_key text; v_recipient uuid;
begin
  if new.bucket_id<>'ci-po-delivery-excel' or new.name !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}_[A-Za-z0-9_-]{1,200}$' then return new; end if;
  if split_part(new.name,'/',1) !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return new; end if;
  v_po:=split_part(new.name,'/',1)::uuid; v_key:=split_part(new.name,'/',2);
  if not exists(select 1 from public.ci_purchase_orders o where o.id=v_po and o.status='ordered' and o.acknowledged_at is not null)
    or not exists(select 1 from public.ci_purchase_order_lines l where l.purchase_order_id=v_po) then return new; end if;
  for v_recipient in
    insert into ci_private.notifications(recipient_id,kind,po_id,file_key,actor_name)
    select p.user_id,'po_delivery_uploaded',v_po,v_key,u.display_name
      from public.ci_user_profiles p
      left join public.ci_user_profiles u on u.user_id::text=new.owner_id
      where p.active and p.user_id::text is distinct from new.owner_id
        and not exists(select 1 from public.ci_purchase_order_lines l where l.purchase_order_id=v_po
          and not exists(select 1 from public.ci_user_access a where a.user_id=p.user_id and a.active
            and a.warehouse_id=l.warehouse_id and a.role in ('admin','supervisor','staff')))
    on conflict(recipient_id,kind,po_id,file_key) do nothing
    returning recipient_id
  loop
    perform ci_private.notification_wake(v_recipient);
  end loop;
  return new;
end $$;

create function ci_private.notification_inbox(p_offset integer default 0)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_user uuid:=auth.uid(); v_topic text; v_items jsonb; v_total bigint; v_unread bigint;
begin
  if v_user is null or not exists(select 1 from public.ci_user_profiles p join public.ci_user_access a on a.user_id=p.user_id
    where p.user_id=v_user and p.active and a.active and a.role in ('admin','supervisor','staff')) then
    return jsonb_build_object('topic',null,'items','[]'::jsonb,'total',0,'unread',0);
  end if;
  insert into ci_private.notification_topics(user_id) values(v_user) on conflict(user_id) do nothing;
  select topic into v_topic from ci_private.notification_topics where user_id=v_user;
  with scoped as materialized (
    select n.* from ci_private.notifications n
    where n.recipient_id=v_user and ci_private.notification_can_read(n.po_id)
  ), page as (
    select * from scoped order by created_at desc,id desc limit 30 offset greatest(coalesce(p_offset,0),0)
  )
  select (select count(*) from scoped),(select count(*) from scoped where read_at is null),
    coalesce((select jsonb_agg(jsonb_build_object(
      'id',n.id,'kind',n.kind,'poId',n.po_id,'poNumber',o.po_number,'fileKey',n.file_key,
      'actorName',n.actor_name,'createdAt',n.created_at,'readAt',n.read_at,
      'status',case when i.status='cancelled' or o.status='cancelled' then 'cancelled'
        when i.id is not null then case when i.status='open' and exists(select 1 from public.ci_invoice_line_progress ip
          where ip.invoice_id=i.id and ip.remaining_quantity>0) then 'partial' else 'received' end
        when d.id is not null then 'draft' else 'pending' end,
      'invoiceId',i.id,'draftId',case when d.status='draft' and d.created_by=v_user then d.id else null end
    ) order by n.created_at desc,n.id desc) from page n
    join public.ci_purchase_orders o on o.id=n.po_id
    left join ci_private.po_delivery_receipts r on r.po_id=n.po_id and r.file_key=n.file_key
    left join public.ci_receive_wizard_drafts d on d.id=r.draft_id
    left join public.ci_invoices i on i.id=coalesce(r.invoice_id,d.invoice_id)), '[]'::jsonb)
  into v_total,v_unread,v_items;
  return jsonb_build_object('topic',v_topic,'items',v_items,'total',v_total,'unread',v_unread);
end $$;
create function ci_private.notification_mark_read(p_id uuid)
returns integer language plpgsql security definer set search_path='' as $$
declare v_user uuid:=auth.uid(); v_changed integer;
begin
  if v_user is null then return 0;end if;
  update ci_private.notifications n set read_at=now() where n.recipient_id=v_user
    and n.read_at is null and (p_id is null or n.id=p_id)
    and ci_private.notification_can_read(n.po_id);
  get diagnostics v_changed=row_count;
  if v_changed>0 then perform ci_private.notification_wake(v_user);end if;
  return v_changed;
end $$;
create function public.ci_notification_inbox(p_offset integer default 0)
returns jsonb language sql set search_path='' as $$ select ci_private.notification_inbox($1) $$;
create function public.ci_notification_mark_read(p_id uuid)
returns integer language sql set search_path='' as $$ select ci_private.notification_mark_read($1) $$;
revoke all on function ci_private.notification_can_read(uuid),ci_private.notification_topic_allowed(text),
  ci_private.notification_wake(uuid),ci_private.notify_po_delivery_upload(),
  ci_private.notification_inbox(integer),ci_private.notification_mark_read(uuid),
  public.ci_notification_inbox(integer),public.ci_notification_mark_read(uuid) from public,anon,authenticated;
grant execute on function ci_private.notification_inbox(integer),ci_private.notification_mark_read(uuid),
  public.ci_notification_inbox(integer),public.ci_notification_mark_read(uuid) to authenticated;
-- The parsed realtime RLS policy calls this predicate by OID. No ci_private
-- schema USAGE or table privileges are given to anon.
grant execute on function ci_private.notification_topic_allowed(text) to anon,authenticated;

do $install$
begin
  if to_regclass('storage.objects') is not null then
    create trigger ci_po_delivery_notification after insert on storage.objects
      for each row execute function ci_private.notify_po_delivery_upload();
  end if;
  if to_regclass('realtime.messages') is not null then
    create policy ci_notification_wake_receive on realtime.messages for select to anon,authenticated
      using (extension='broadcast' and topic=(select realtime.topic())
        and ci_private.notification_topic_allowed((select realtime.topic())));
  end if;
end $install$;
