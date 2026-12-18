-- ============================================================================
-- Audit CRM Portal — full schema for a FRESH Supabase project (no data).
-- Run this entire file in the new project's SQL Editor.
-- Project: hkilpaqajmfqqhrbesju
-- ============================================================================

create extension if not exists "uuid-ossp";
create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- leads
-- ---------------------------------------------------------------------------
create table if not exists public.leads (
  id uuid primary key default uuid_generate_v4(),
  company_name text not null,
  contact_name text,
  contact_email text,
  phone text,
  status text not null default 'qualified'
    check (status in ('new', 'qualified', 'quoted', 'won', 'lost')),
  stage text not null default 'NEW'
    check (stage in ('NEW', 'QUOTED', 'AUDIT_SCHEDULED', 'AUDIT_IN_PROGRESS', 'CERTIFIED', 'LOST')),
  audit_stage text not null default 'intake'
    check (audit_stage in ('intake', 'in_progress', 'review', 'certified', 'expired')),
  specs jsonb not null default '{}'::jsonb,
  standards text[],
  employee_count integer,
  next_recert_due date,
  last_contacted_at timestamptz,
  next_follow_up_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_leads_status on public.leads(status);
create index if not exists idx_leads_contact_email on public.leads(contact_email);

-- ---------------------------------------------------------------------------
-- email_threads / email_messages
-- ---------------------------------------------------------------------------
create table if not exists public.email_threads (
  id uuid primary key default uuid_generate_v4(),
  lead_id uuid not null references public.leads(id) on delete cascade,
  subject text not null,
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists idx_email_threads_lead on public.email_threads(lead_id);

create table if not exists public.email_messages (
  id uuid primary key default uuid_generate_v4(),
  thread_id uuid not null references public.email_threads(id) on delete cascade,
  direction text not null check (direction in ('inbound', 'outbound')),
  sender_email text not null,
  recipient_email text,
  subject text,
  body_text text,
  body_html text,
  provider_message_id text unique,
  attachments jsonb not null default '[]'::jsonb,
  extracted_requirements jsonb,
  sent_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists idx_email_messages_thread on public.email_messages(thread_id, sent_at);
create unique index if not exists idx_email_messages_provider_id
  on public.email_messages(provider_message_id)
  where provider_message_id is not null;

-- ---------------------------------------------------------------------------
-- quotations / audits / thread_notes / quote_events
-- ---------------------------------------------------------------------------
create table if not exists public.quotations (
  id uuid primary key default uuid_generate_v4(),
  lead_id uuid not null references public.leads(id) on delete cascade,
  quote_number text not null unique
    default 'QT-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
  approval_token text not null unique default encode(gen_random_bytes(24), 'hex'),
  currency text not null default 'USD',
  mandays integer not null default 0,
  total_amount numeric(12, 2) not null default 0,
  items jsonb not null default '[]'::jsonb,
  status text not null default 'DRAFT'
    check (status in ('DRAFT', 'SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED')),
  is_active boolean not null default false,
  sent_at timestamptz,
  accepted_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_quotations_lead on public.quotations(lead_id);
create index if not exists idx_quotations_token on public.quotations(approval_token);
create index if not exists idx_quotations_active
  on public.quotations(lead_id, is_active) where is_active;

create table if not exists public.audits (
  id uuid primary key default uuid_generate_v4(),
  lead_id uuid not null references public.leads(id) on delete cascade,
  type text not null default 'initial',
  status text not null default 'scheduled'
    check (status in ('scheduled', 'in_progress', 'completed', 'failed')),
  scheduled_for date,
  completed_at timestamptz,
  recertify_due_at date,
  findings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_audits_lead on public.audits(lead_id);
create index if not exists idx_audits_recertify on public.audits(recertify_due_at)
  where recertify_due_at is not null;

create table if not exists public.thread_notes (
  id uuid primary key default uuid_generate_v4(),
  thread_id uuid not null references public.email_threads(id) on delete cascade,
  author text not null default 'team',
  body text not null,
  created_at timestamptz not null default now()
);
create index if not exists idx_thread_notes_thread on public.thread_notes(thread_id, created_at desc);

create table if not exists public.quote_events (
  id uuid primary key default uuid_generate_v4(),
  quotation_id uuid references public.quotations(id) on delete cascade,
  approval_token text not null,
  event_type text not null check (event_type in ('open', 'click')),
  user_agent text,
  created_at timestamptz not null default now()
);
create index if not exists idx_quote_events_token on public.quote_events(approval_token, event_type);
create index if not exists idx_quote_events_quotation on public.quote_events(quotation_id);

-- ---------------------------------------------------------------------------
-- Triggers & functions
-- ---------------------------------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_leads_touch on public.leads;
create trigger trg_leads_touch before update on public.leads
  for each row execute function public.touch_updated_at();
drop trigger if exists trg_quotations_touch on public.quotations;
create trigger trg_quotations_touch before update on public.quotations
  for each row execute function public.touch_updated_at();
drop trigger if exists trg_audits_touch on public.audits;
create trigger trg_audits_touch before update on public.audits
  for each row execute function public.touch_updated_at();

-- Quote accepted → create audit + advance lead
create or replace function public.handle_quote_accepted()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'ACCEPTED' and old.status is distinct from 'ACCEPTED' then
    insert into public.audits (lead_id, type, status, scheduled_for, recertify_due_at)
    values (new.lead_id, 'initial', 'scheduled', current_date, current_date + interval '90 days');
    update public.leads
    set status = 'won', stage = 'AUDIT_SCHEDULED', audit_stage = 'in_progress', updated_at = now()
    where id = new.lead_id;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_quote_accepted on public.quotations;
create trigger trg_quote_accepted after update on public.quotations
  for each row execute function public.handle_quote_accepted();

-- Lead certified → schedule recertification audit
create or replace function public.handle_lead_certified()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.audit_stage = 'certified' and (old.audit_stage is distinct from 'certified') then
    insert into public.audits (lead_id, type, status, scheduled_for, recertify_due_at)
    values (new.id, 'initial', 'scheduled', current_date, current_date + interval '90 days');
  end if;
  new.updated_at = now();
  return new;
end;
$$;
drop trigger if exists trg_lead_certified on public.leads;
create trigger trg_lead_certified before update on public.leads
  for each row execute function public.handle_lead_certified();

-- ---------------------------------------------------------------------------
-- Grants: tables created in the SQL Editor don't automatically grant access
-- to the API roles — without this every query fails with "permission denied".
-- ---------------------------------------------------------------------------
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;
grant all on all functions in schema public to anon, authenticated, service_role;

alter default privileges in schema public
  grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on functions to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Row Level Security — authenticated users only (no anon access)
-- IMPORTANT: create at least one Supabase Auth user BEFORE relying on the UI.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array[
    'leads','email_threads','email_messages','quotations','audits',
    'thread_notes','quote_events'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "authenticated full access %I" on public.%I', t, t);
    execute format(
      'create policy "authenticated full access %I" on public.%I for all to authenticated using (true) with check (true)',
      t, t
    );
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Storage bucket for email attachments (private)
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('email-attachments', 'email-attachments', false)
on conflict (id) do nothing;

-- Authenticated users can upload/download attachments via signed URLs.
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'authenticated email-attachments'
  ) then
    create policy "authenticated email-attachments" on storage.objects
      for all to authenticated
      using (bucket_id = 'email-attachments')
      with check (bucket_id = 'email-attachments');
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Realtime: publish tables so the portal live-updates
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['leads','email_threads','email_messages','quotations','audits','thread_notes','quote_events'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- Line items on quotations (added after initial release — idempotent)
alter table public.quotations
  add column if not exists items jsonb not null default '[]'::jsonb;

-- Structured quotation fields (idempotent)
alter table public.quotations add column if not exists standard text;
alter table public.quotations add column if not exists enquiry_type text;

-- Tombstones: messages deleted in the CRM must never be re-imported by sync
create table if not exists public.deleted_messages (
  provider_message_id text primary key,
  deleted_at timestamptz not null default now()
);
alter table public.deleted_messages enable row level security;
drop policy if exists "authenticated full access deleted_messages" on public.deleted_messages;
create policy "authenticated full access deleted_messages" on public.deleted_messages
  for all to authenticated using (true) with check (true);
grant all on public.deleted_messages to anon, authenticated, service_role;

-- Per-folder sync watermarks for incremental sync
create table if not exists public.sync_state (
  folder text primary key,
  last_sync_at timestamptz not null default now()
);
alter table public.sync_state enable row level security;
drop policy if exists "authenticated full access sync_state" on public.sync_state;
create policy "authenticated full access sync_state" on public.sync_state
  for all to authenticated using (true) with check (true);
grant all on public.sync_state to anon, authenticated, service_role;

-- Per-conversation client name override (persists for the thread lifecycle)
alter table public.email_threads add column if not exists client_name text;

-- New leads default to "qualified" — inbound enquiries are pre-qualified
alter table public.leads alter column status set default 'qualified';
