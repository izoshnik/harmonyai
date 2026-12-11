-- Apply after 2026-11-23-funpay-automation.sql. Existing sellers stay opted out.
begin;
alter table public.funpay_automation_accounts
  add column if not exists keep_online boolean not null default false,
  add column if not exists last_heartbeat timestamptz,
  add column if not exists heartbeat_issue text,
  add column if not exists chat_issue text;

-- One cron tick can serve several sellers. Each lease is checked with its owner.
create or replace function public.funpay_claim_account(p_lease uuid)
returns setof public.funpay_automation_accounts
language sql set search_path = public as $$
  with candidate as (
    select owner from public.funpay_automation_accounts
    where next_poll <= now() and (lease_until is null or lease_until < now())
    order by next_poll, owner limit 4 for update skip locked
  )
  update public.funpay_automation_accounts a
  set lease_id = p_lease, lease_until = now() + interval '2 minutes'
  from candidate where a.owner = candidate.owner returning a.*;
$$;
revoke all on function public.funpay_claim_account(uuid) from public, anon, authenticated;
grant execute on function public.funpay_claim_account(uuid) to service_role;
commit;
