begin;

create table public.ai_request_guard (
  user_id uuid primary key references auth.users(id) on delete cascade,
  lease_token uuid,
  blocked_until timestamptz not null default '-infinity',
  recent_requests jsonb not null default '{}'
);

alter table public.ai_request_guard enable row level security;
revoke all on public.ai_request_guard from public, anon, authenticated, service_role;
grant select, insert, update on public.ai_request_guard to service_role;

-- Serializes both routes by account without holding a database lock during HTTP.
-- A zero result admits the caller. Positive results are retry delays in seconds.
create function public.claim_ai_request(p_user_id uuid, p_fingerprint text, p_token uuid)
returns integer language plpgsql security invoker set search_path = pg_catalog as $$
declare
  guard public.ai_request_guard%rowtype;
  checked_at timestamptz;
  retry_at timestamptz;
  recent jsonb;
begin
  if p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' or p_token is null then
    raise exception 'Invalid AI request guard parameters' using errcode = '22023';
  end if;

  insert into public.ai_request_guard (user_id) values (p_user_id)
  on conflict (user_id) do nothing;

  select * into strict guard from public.ai_request_guard
    where user_id = p_user_id for update;

  checked_at := clock_timestamp();
  retry_at := greatest(guard.blocked_until, (guard.recent_requests ->> p_fingerprint)::timestamptz);
  if retry_at > checked_at then
    return greatest(1, ceil(extract(epoch from retry_at - checked_at))::integer);
  end if;

  select coalesce(jsonb_object_agg(entry.key, entry.value), '{}') into recent
    from jsonb_each(guard.recent_requests) as entry
    where (entry.value #>> '{}')::timestamptz > checked_at;

  update public.ai_request_guard
    set lease_token = p_token,
        blocked_until = checked_at + interval '90 seconds',
        recent_requests = recent || jsonb_build_object(p_fingerprint, checked_at + interval '120 seconds')
    where user_id = p_user_id;
  return 0;
end $$;

-- Release only a matching, still-active lease after a usable Gateway response.
create function public.finish_ai_request(p_user_id uuid, p_token uuid)
returns void language sql security invoker set search_path = pg_catalog as $$
  update public.ai_request_guard
    set lease_token = null, blocked_until = clock_timestamp() + interval '5 seconds'
    where user_id = p_user_id and lease_token = p_token and blocked_until > clock_timestamp();
$$;

revoke all on function public.claim_ai_request(uuid, text, uuid),
  public.finish_ai_request(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.claim_ai_request(uuid, text, uuid),
  public.finish_ai_request(uuid, uuid) to service_role;

commit;
