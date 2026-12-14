begin;

-- A verified exception can predate the RU database. Do not retain account
-- records, raw provider payloads or a foreign key to a local subscription.
create table public.yookassa_webhook_exceptions (
  shop_id text not null check (length(shop_id) between 1 and 128),
  event text not null check (event in (
    'payment.succeeded', 'payment.canceled', 'payment.waiting_for_capture', 'refund.succeeded'
  )),
  object_id text not null check (length(object_id) between 1 and 128),
  payment_id text not null check (length(payment_id) between 1 and 128),
  amount numeric(16, 2),
  currency text check (currency is null or currency ~ '^[A-Z]{3}$'),
  reason text not null check (length(reason) between 1 and 64),
  recorded_at timestamptz not null default now(),
  primary key (shop_id, event, object_id)
);

alter table public.yookassa_webhook_exceptions enable row level security;
revoke all on public.yookassa_webhook_exceptions from public, anon, authenticated, service_role;
grant select, insert on public.yookassa_webhook_exceptions to service_role;

commit;
