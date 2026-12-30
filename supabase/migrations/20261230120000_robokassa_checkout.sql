-- Robokassa extends the existing order, activation, and refund ledgers.
-- Existing order IDs, amounts, grants and YooKassa callback signatures are preserved.
begin;

create table public.robokassa_invoices (
  inv_id integer generated always as identity primary key,
  subscription_id uuid not null unique references public.payment_intents(subscription_id) on delete cascade,
  merchant text not null check (merchant ~ '^[A-Za-z0-9_.-]{1,80}$'),
  mode text not null check (mode in ('test', 'live')),
  op_key text unique check (op_key is null or (mode = 'live' and op_key ~ '^[A-Za-z0-9_-]{1,128}$'))
);

create table public.robokassa_refund_requests (
  id uuid primary key,
  inv_id integer not null references public.robokassa_invoices(inv_id) on delete cascade,
  amount_kopecks integer not null check (amount_kopecks > 0),
  request_id uuid unique,
  state text not null default 'creating'
    check (state in ('creating', 'uncertain', 'requested', 'rejected', 'canceled', 'finished')),
  created_at timestamptz not null default now(),
  check ((request_id is not null) = (state in ('requested', 'canceled', 'finished')))
);
create index robokassa_refund_requests_invoice_idx on public.robokassa_refund_requests(inv_id);

alter table public.robokassa_invoices enable row level security;
alter table public.robokassa_refund_requests enable row level security;
revoke all on public.robokassa_invoices, public.robokassa_refund_requests from public, anon, authenticated, service_role;
revoke all on sequence public.robokassa_invoices_inv_id_seq from public, anon, authenticated, service_role;
grant select, insert, update on public.robokassa_invoices, public.robokassa_refund_requests to service_role;
grant usage on sequence public.robokassa_invoices_inv_id_seq to service_role;

create function public.claim_robokassa_invoice(p_user_id uuid, p_intent_id uuid, p_plan text, p_merchant text, p_mode text)
returns jsonb language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  intent public.payment_intents%rowtype;
  invoice public.robokassa_invoices%rowtype;
  sub_id uuid;
begin
  if current_user <> 'service_role' then raise insufficient_privilege; end if;
  if p_user_id is null or p_intent_id is null or coalesce(p_plan, '') not in ('single', 'unlimited')
    or coalesce(p_merchant, '') !~ '^[A-Za-z0-9_.-]{1,80}$' or coalesce(p_mode, '') not in ('test', 'live') then
    return jsonb_build_object('ok', false, 'reason', 'bad_arguments');
  end if;

  -- Same lock and primary key as claim_payment_intent. Switching providers
  -- must not create a second order for an existing checkout intent.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_intent_id::text, 0));
  select * into intent from public.payment_intents where user_id = p_user_id and id = p_intent_id for update;
  if found then
    select * into invoice from public.robokassa_invoices where subscription_id = intent.subscription_id for update;
    if not found or intent.plan <> p_plan or invoice.merchant <> p_merchant or invoice.mode <> p_mode then
      return jsonb_build_object('ok', false, 'reason', 'reconciliation_required');
    end if;
  else
    sub_id := gen_random_uuid();
    insert into public.subscriptions(id, user_id, plan, status, provider)
      values (sub_id, p_user_id, p_plan, 'pending', 'robokassa');
    insert into public.payment_intents(user_id, id, subscription_id, plan, provider_shop_id, return_url)
      values (p_user_id, p_intent_id, sub_id, p_plan, p_merchant, '/app?payment=return');
    insert into public.robokassa_invoices(subscription_id, merchant, mode)
      values (sub_id, p_merchant, p_mode) returning * into invoice;
  end if;
  return jsonb_build_object('ok', true, 'inv_id', invoice.inv_id, 'subscription_id', invoice.subscription_id,
    'plan', p_plan, 'paid', invoice.op_key is not null);
end $$;

-- Permit the existing issuance algorithm to act for Robokassa only after its
-- own verified operation is recorded by the grant RPC in the same transaction.
create or replace function public.grant_single_payment(p_subscription_id uuid,p_payment_id text)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare s public.subscriptions%rowtype; a public.single_payment_activations%rowtype; activated timestamptz := now();
begin
  if current_user <> 'service_role' then raise insufficient_privilege; end if;
  if p_subscription_id is null or p_payment_id is null or btrim(p_payment_id)='' then return jsonb_build_object('ok',false,'reason','bad_arguments'); end if;
  select * into s from public.subscriptions where id=p_subscription_id for update;
  if not found then return jsonb_build_object('ok',false,'reason','subscription_not_found'); end if;
  if s.plan<>'single' then return jsonb_build_object('ok',false,'reason','plan_mismatch'); end if;
  if (s.provider is distinct from 'yookassa' and not exists (
    select 1 from public.robokassa_invoices r
      where s.provider='robokassa' and r.subscription_id=s.id and r.mode='live' and r.op_key is not null
        and p_payment_id='robokassa:'||r.merchant||':'||r.inv_id::text
  )) or (s.provider_payment_id is not null and s.provider_payment_id<>p_payment_id) then
    return jsonb_build_object('ok',false,'reason','payment_mismatch');
  end if;
  select * into a from public.single_payment_activations where payment_id=p_payment_id or subscription_id=s.id;
  if found then
    if a.subscription_id<>s.id or a.payment_id<>p_payment_id then return jsonb_build_object('ok',false,'reason','payment_mismatch'); end if;
    return jsonb_build_object('ok',true,'granted',false,'reason','already_processed','status',s.status,'activated_at',a.activated_at);
  end if;
  -- Preserve pre-migration paid/expired rights; do not reissue legacy credit.
  if s.status in ('active','expired') then return jsonb_build_object('ok',true,'granted',false,'reason','already_processed_legacy','status',s.status,'activated_at',s.starts_at); end if;
  insert into public.single_payment_activations(payment_id,subscription_id,user_id,activated_at)
    values(p_payment_id,s.id,s.user_id,activated) on conflict do nothing;
  if not found then return jsonb_build_object('ok',false,'reason','payment_mismatch'); end if;
  update public.subscriptions set provider_payment_id=coalesce(provider_payment_id,p_payment_id),status='active',starts_at=activated,expires_at=null where id=s.id;
  return jsonb_build_object('ok',true,'granted',true,'status','active','activated_at',activated);
end $$;

create or replace function public.apply_payment_refund(
  p_refund_id text, p_subscription_id uuid, p_payment_id text,
  p_amount_kopecks integer, p_is_full boolean
) returns jsonb language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare
  sub public.subscriptions%rowtype;
  prof public.profiles%rowtype;
  act public.payment_activations%rowtype;
  existing public.payment_refunds%rowtype;
  price integer;
  decision text;
begin
  if current_user <> 'service_role' then raise insufficient_privilege; end if;
  if nullif(btrim(p_refund_id),'') is null or length(p_refund_id)>128
    or nullif(btrim(p_payment_id),'') is null or length(p_payment_id)>128
    or p_amount_kopecks is null or p_amount_kopecks<=0 or p_is_full is null then
    return jsonb_build_object('ok',false,'reason','bad_arguments');
  end if;

  -- The grant path locks this row first too. Lock the profile second when
  -- reading usage or shortening unlimited, as the consume/grant paths do.
  select * into sub from public.subscriptions where id=p_subscription_id for update;
  if not found or (sub.provider is distinct from 'yookassa' and not exists (
    select 1 from public.robokassa_invoices r
    join public.robokassa_refund_requests f on f.inv_id=r.inv_id
      where sub.provider='robokassa' and r.subscription_id=sub.id and r.mode='live' and r.op_key is not null
        and p_payment_id='robokassa:'||r.merchant||':'||r.inv_id::text
        and p_refund_id='robokassa:'||f.request_id::text
        and f.state='finished' and f.amount_kopecks=p_amount_kopecks
  ))
    or (sub.provider_payment_id is not null and sub.provider_payment_id<>p_payment_id)
    or (sub.provider_payment_id is null and sub.status in ('active','expired')) then
    return jsonb_build_object('ok',false,'reason','payment_mismatch');
  end if;
  price := case sub.plan when 'single' then 14900 when 'unlimited' then 44900 end;
  if price is null or p_amount_kopecks>price or p_is_full is distinct from (p_amount_kopecks=price) then
    return jsonb_build_object('ok',false,'reason','amount_mismatch');
  end if;
  select * into existing from public.payment_refunds where refund_id=p_refund_id;
  if found then
    if (existing.payment_id, existing.subscription_id, existing.amount_kopecks, existing.is_full)
      is distinct from (p_payment_id, sub.id, p_amount_kopecks, p_is_full) then
      return jsonb_build_object('ok',false,'reason','refund_mismatch');
    end if;
    return jsonb_build_object('ok',true,'outcome',existing.outcome);
  end if;

  if not p_is_full then
    decision := 'review_partial';
  elsif exists (select 1 from public.payment_refunds where payment_id=p_payment_id and is_full) then
    decision := 'already_refunded';
  elsif sub.status in ('pending','cancelled','failed') then
    update public.subscriptions set status='cancelled',provider_payment_id=p_payment_id where id=sub.id;
    decision := 'blocked_pending';
  else
    select * into prof from public.profiles where id=sub.user_id for update;
    if sub.plan='single' then
      -- Usage is aggregate. The first use is free, so zero or one total use
      -- proves this credit is still whole. After that we cannot attribute it.
      if sub.status='active' and sub.starts_at is not null and sub.expires_at is null
        and prof.calculations_used between 0 and 1 then
        update public.subscriptions set status='cancelled' where id=sub.id;
        decision := 'revoked_single';
      else
        decision := 'review_single_usage';
      end if;
    else
      select * into act from public.payment_activations
       where payment_id=p_payment_id and subscription_id=sub.id and user_id=sub.user_id;
      if act.premium_until_after<=clock_timestamp() then
        decision := 'already_expired';
      elsif sub.status='active' and prof.plan='unlimited'
        and sub.expires_at=act.premium_until_after and prof.premium_until=act.premium_until_after
        and act.premium_until_after=greatest(act.premium_until_before,act.activated_at)+interval '30 days'
        and not exists (
          select 1 from public.subscriptions other where other.user_id=sub.user_id and other.id<>sub.id
           and other.plan='unlimited' and other.status='active'
           and other.expires_at>greatest(act.premium_until_before,clock_timestamp())
        ) then
        -- Only the tail can be removed without changing any other payment's term.
        perform set_config('mprof.unlimited_grant','on',true);
        update public.profiles set premium_until=act.premium_until_before where id=sub.user_id;
        update public.subscriptions set status='cancelled' where id=sub.id;
        perform set_config('mprof.unlimited_grant','',true);
        decision := 'revoked_unlimited';
      else
        decision := 'review_unlimited_attribution';
      end if;
    end if;
  end if;

  insert into public.payment_refunds(refund_id,payment_id,subscription_id,amount_kopecks,is_full,outcome)
    values(p_refund_id,p_payment_id,sub.id,p_amount_kopecks,p_is_full,decision);
  return jsonb_build_object('ok',true,'outcome',decision);
end $$;

create function public.grant_robokassa_payment(p_inv_id integer, p_merchant text, p_subscription_id uuid,
  p_op_key text, p_amount_kopecks integer)
returns jsonb language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  invoice public.robokassa_invoices%rowtype;
  sub public.subscriptions%rowtype;
  payment_id text;
  grant_result jsonb;
begin
  if current_user <> 'service_role' then raise insufficient_privilege; end if;
  if coalesce(p_op_key, '') !~ '^[A-Za-z0-9_-]{1,128}$' then
    return jsonb_build_object('ok', false, 'reason', 'bad_operation');
  end if;
  -- Checkout locks intent then invoice. Keep this order for concurrent retries.
  perform 1 from public.payment_intents where subscription_id = p_subscription_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'unknown_order'); end if;
  select * into invoice from public.robokassa_invoices
    where inv_id = p_inv_id and merchant = p_merchant and subscription_id = p_subscription_id and mode = 'live' for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'unknown_invoice'); end if;
  select * into sub from public.subscriptions where id = invoice.subscription_id for update;
  if not found or sub.provider is distinct from 'robokassa'
    or coalesce(p_amount_kopecks, 0) <> coalesce(case sub.plan when 'single' then 14900 when 'unlimited' then 44900 end, -1) then
    return jsonb_build_object('ok', false, 'reason', 'payment_mismatch');
  end if;
  if invoice.op_key is not null then
    return jsonb_build_object('ok', invoice.op_key = p_op_key, 'granted', false);
  end if;

  payment_id := 'robokassa:' || invoice.merchant || ':' || invoice.inv_id::text;
  update public.robokassa_invoices set op_key = p_op_key where inv_id = invoice.inv_id;
  if sub.plan = 'single' then
    grant_result := public.grant_single_payment(sub.id, payment_id);
  else
    grant_result := public.grant_unlimited_payment(sub.id, payment_id);
  end if;
  if (grant_result->>'granted')::boolean is distinct from true then
    raise exception 'Robokassa entitlement grant did not commit';
  end if;
  update public.payment_intents set provider_payment_id = payment_id, provider_status = 'succeeded'
    where subscription_id = sub.id;
  return jsonb_build_object('ok', true, 'granted', true);
end $$;

create function public.begin_robokassa_refund(p_id uuid, p_inv_id integer, p_merchant text, p_amount_kopecks integer)
returns jsonb language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  invoice public.robokassa_invoices%rowtype;
  existing public.robokassa_refund_requests%rowtype;
  price integer;
  refunded bigint;
begin
  if current_user <> 'service_role' then raise insufficient_privilege; end if;
  if p_id is null or coalesce(p_amount_kopecks, 0) <= 0 then return null; end if;

  select * into invoice from public.robokassa_invoices
    where inv_id = p_inv_id and merchant = p_merchant and mode = 'live' and op_key is not null for update;
  if not found then return null; end if;
  select * into existing from public.robokassa_refund_requests where id = p_id;
  if found then
    if existing.inv_id <> invoice.inv_id or existing.amount_kopecks <> p_amount_kopecks then return null; end if;
    return jsonb_build_object('action', 'existing', 'state', existing.state);
  end if;

  if exists (select 1 from public.robokassa_refund_requests
    where inv_id = p_inv_id and state in ('creating', 'uncertain', 'requested')) then return null; end if;
  select case plan when 'single' then 14900 when 'unlimited' then 44900 end into price
    from public.payment_intents where subscription_id = invoice.subscription_id;
  select coalesce(sum(amount_kopecks), 0) into refunded from public.robokassa_refund_requests
    where inv_id = p_inv_id and state = 'finished';
  if price is null or p_amount_kopecks > price - refunded then return null; end if;

  insert into public.robokassa_refund_requests(id, inv_id, amount_kopecks)
    values (p_id, p_inv_id, p_amount_kopecks);
  return jsonb_build_object('action', 'send', 'op_key', invoice.op_key, 'payment_amount', price);
end $$;

create function public.apply_robokassa_refund(p_id uuid, p_request_id uuid)
returns jsonb language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  invoice public.robokassa_invoices%rowtype;
  refund public.robokassa_refund_requests%rowtype;
  price integer;
  result jsonb;
begin
  if current_user <> 'service_role' then raise insufficient_privilege; end if;
  -- Same invoice-first ordering as begin_robokassa_refund.
  select i.* into invoice from public.robokassa_invoices i
    join public.robokassa_refund_requests r on r.inv_id = i.inv_id
    where r.id = p_id and i.mode = 'live' for update of i;
  if not found then return null; end if;
  select * into refund from public.robokassa_refund_requests
    where id = p_id and request_id = p_request_id and state in ('requested', 'finished') for update;
  if not found then return null; end if;
  select case plan when 'single' then 14900 when 'unlimited' then 44900 end into price
    from public.payment_intents where subscription_id = invoice.subscription_id;
  update public.robokassa_refund_requests set state = 'finished' where id = refund.id;
  result := public.apply_payment_refund('robokassa:' || refund.request_id::text, invoice.subscription_id,
    'robokassa:' || invoice.merchant || ':' || invoice.inv_id::text,
    refund.amount_kopecks, refund.amount_kopecks = price);
  if (result->>'ok')::boolean is distinct from true then raise exception 'Robokassa refund did not commit'; end if;
  return result;
end $$;

revoke all on function public.claim_robokassa_invoice(uuid, uuid, text, text, text),
  public.grant_robokassa_payment(integer, text, uuid, text, integer),
  public.begin_robokassa_refund(uuid, integer, text, integer),
  public.apply_robokassa_refund(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.claim_robokassa_invoice(uuid, uuid, text, text, text),
  public.grant_robokassa_payment(integer, text, uuid, text, integer),
  public.begin_robokassa_refund(uuid, integer, text, integer),
  public.apply_robokassa_refund(uuid, uuid)
  to service_role;

commit;
