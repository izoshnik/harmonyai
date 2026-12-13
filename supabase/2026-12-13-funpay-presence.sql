-- Run after 2026-12-11-funpay-online.sql and deployment of the new worker.
-- Reuses the existing Vault entries. No changes to seller opt-in or sales leases.
begin;
do $$
begin
  if not exists (select 1 from vault.decrypted_secrets where name='funpay_worker_url'
      and decrypted_secret like 'https://%/api/util?op=funpay-worker')
    or not exists (select 1 from vault.decrypted_secrets where name='funpay_worker_secret'
      and length(trim(decrypted_secret)) >= 32) then
    raise exception 'Check funpay_worker_url and funpay_worker_secret in Vault';
  end if;
end $$;

alter table public.funpay_automation_accounts
  add column if not exists presence_due timestamptz not null default now(),
  add column if not exists presence_lease uuid;

create index if not exists funpay_presence_due_idx
  on public.funpay_automation_accounts(presence_due, owner) where keep_online;

create or replace function public.funpay_claim_presence(p_lease uuid)
returns table(owner uuid, seller_id text, credential text)
language sql set search_path = public as $$
  with due as (
    select a.owner from public.funpay_automation_accounts a
    where a.keep_online and a.presence_due <= now()
    order by a.presence_due, a.owner limit 16 for update skip locked
  )
  update public.funpay_automation_accounts a
    set presence_lease=p_lease, presence_due=now()+interval '25 seconds'
    from due where a.owner=due.owner
    returning a.owner,a.seller_id,a.credential;
$$;
revoke all on function public.funpay_claim_presence(uuid) from public, anon, authenticated;
grant execute on function public.funpay_claim_presence(uuid) to service_role;

-- A separate schedule keeps a slow sales sync from skipping a presence tick.
-- No HTTP invocation when nobody has opted in or all sellers are backing off.
select cron.schedule('harmonyai-funpay-presence','30 seconds',$job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name='funpay_worker_url'),
    headers := jsonb_build_object('Content-Type','application/json','Authorization',
      'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name='funpay_worker_secret')),
    body := '{"mode":"presence"}'::jsonb, timeout_milliseconds := 25000
  )
  where exists (select 1 from public.funpay_automation_accounts where keep_online and presence_due <= now());
$job$);
commit;
